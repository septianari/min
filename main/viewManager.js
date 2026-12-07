var viewMap = {} // id: view
var viewStateMap = {} // id: view state

var temporaryPopupViews = {} // id: view
var privateViewPartitionPrefix = 'persist:private-'
var privateSessionClearPromise = Promise.resolve()

// per-session allowlist of HTTPS origins that the user explicitly chose to bypass certificate errors for
var insecureCertAllowlist = new WeakMap() // Session -> Set(origin)

// rate limit on "open in app" requests
var globalLaunchRequests = 0
var externalProtocolAutoOpenSetting = 'externalProtocolAutoOpen'

// Some sites ship their own Electron/desktop app and mark parts of their UI with
// -webkit-app-region: drag (e.g. the header on chatgpt.com). Electron applies draggable
// regions from any WebContentsView to the native window, so those parts of the page become
// the window caption: clicks are swallowed, dragging moves the window and double-clicking
// maximizes it. Tab content must never control the window chrome, so drag regions are
// disabled for every view. The CSS is inserted with user origin because pages that use
// !important (chatgpt.com does) would otherwise win over an author-origin rule.
const disablePageDragRegionsCSS = '* { -webkit-app-region: no-drag !important; }'

function createWebContentsView (preferences, contents) {
  const view = new WebContentsView({ webPreferences: preferences, ...(contents ? { webContents: contents } : {}) })
  view.webContents.on('will-frame-navigate', function (event) {
    if (event.url?.startsWith('min:')) {
      event.preventDefault()
      console.warn('Blocked navigation to URL', event.url)
    }
  })
  // the styles are per-document, so they need to be re-applied after every navigation
  view.webContents.on('dom-ready', function () {
    if (!view.webContents.isDestroyed()) {
      view.webContents.insertCSS(disablePageDragRegionsCSS, { cssOrigin: 'user' }).catch(function (e) {
        console.warn('failed to disable page drag regions', e)
      })
    }
  })
  return view
}

function getHTTPSOrigin (url) {
  if (!url) {
    return null
  }

  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'wss:') {
      return null
    }
    return parsed.origin.replace('wss://', 'https://')
  } catch (e) {
    return null
  }
}

function getAllowlistForSession (ses) {
  if (!ses) {
    return null
  }

  let set = insecureCertAllowlist.get(ses)
  if (!set) {
    set = new Set()
    insecureCertAllowlist.set(ses, set)
  }
  return set
}

function isOriginAllowedForSession (ses, origin) {
  const set = insecureCertAllowlist.get(ses)
  return !!(set && set.has(origin))
}

function getURLOriginIfWeb (url) {
  if (!url) {
    return null
  }

  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin
    }
  } catch (e) {}

  return null
}

function getProtocolName (url) {
  try {
    return new URL(url).protocol.replace(':', '').toLowerCase()
  } catch (e) {
    return (url.split(':')[0] || '').toLowerCase()
  }
}

function getExternalProtocolSourceURL (event, targetURL, webContents) {
  const senderFrameURL = event?.senderFrame?.url
  if (senderFrameURL && senderFrameURL !== targetURL) {
    return senderFrameURL
  }

  const currentURL = webContents?.getURL()
  if (currentURL && currentURL !== targetURL) {
    return currentURL
  }

  return ''
}

function getExternalProtocolPreferenceKey (sourceURL, targetURL) {
  const protocolName = getProtocolName(targetURL)
  const sourceOrigin = getURLOriginIfWeb(sourceURL)

  if (sourceOrigin) {
    return sourceOrigin + '|' + protocolName
  }

  return '*|' + protocolName
}

function shouldAutoOpenExternalProtocol (sourceURL, targetURL) {
  const autoOpenSettings = settings.get(externalProtocolAutoOpenSetting) || {}
  const key = getExternalProtocolPreferenceKey(sourceURL, targetURL)
  const wildcardKey = '*|' + getProtocolName(targetURL)

  return autoOpenSettings[key] === true || autoOpenSettings[wildcardKey] === true
}

function saveAutoOpenExternalProtocolPreference (sourceURL, targetURL) {
  const key = getExternalProtocolPreferenceKey(sourceURL, targetURL)
  const current = settings.get(externalProtocolAutoOpenSetting) || {}

  settings.set(externalProtocolAutoOpenSetting, Object.assign({}, current, {
    [key]: true
  }))
}

function formatExternalAppPromptText (stringId, fallbackTemplate, appName) {
  const localizedValue = l(stringId)
  const safeTemplate = typeof localizedValue === 'string' ? localizedValue : fallbackTemplate
  return safeTemplate.replace('%s', appName).replace(/\\/g, '')
}

function getExternalProtocolSourceDisplay (sourceURL) {
  try {
    const parsed = new URL(sourceURL)
    if (parsed.hostname) {
      return '"' + parsed.hostname + '"'
    }
  } catch (e) {}

  return '"This page"'
}

function getDefaultViewWebPreferences () {
  return (
    {
      nodeIntegration: false,
      nodeIntegrationInSubFrames: true,
      scrollBounce: true,
      safeDialogs: true,
      safeDialogsMessage: 'Prevent this page from creating additional dialogs',
      preload: __dirname + '/dist/preload.js',
      contextIsolation: true,
      sandbox: true,
      enableRemoteModule: false,
      allowPopups: false,
      // partition: partition || 'persist:webcontent',
      enableWebSQL: false,
      autoplayPolicy: (settings.get('enableAutoplay') ? 'no-user-gesture-required' : 'user-gesture-required'),
      // match Chrome's default for anti-fingerprinting purposes (Electron defaults to 0)
      minimumFontSize: 6,
      javascript: !(settings.get('filtering')?.contentTypes?.includes('script')),
      spellcheck: settings.get('enableSpellcheck') !== false
    }
  )
}

function updateSpellcheck () {
  const enabled = settings.get('enableSpellcheck') !== false
  session.defaultSession.setSpellCheckerEnabled(enabled)
  for (var id in viewMap) {
    const view = viewMap[id]
    if (view.webContents && !view.webContents.isDestroyed()) {
      view.webContents.session.setSpellCheckerEnabled(enabled)
    }
  }
}

settings.listen('enableSpellcheck', function (value) {
  if (app.isReady()) {
    updateSpellcheck()
  }
})

app.once('ready', function () {
  updateSpellcheck()
})

function isPrivateViewPartition (partition) {
  return typeof partition === 'string' && partition.startsWith(privateViewPartitionPrefix)
}

function clearPrivateViewSessionData (partition) {
  if (!isPrivateViewPartition(partition)) {
    return Promise.resolve()
  }

  privateSessionClearPromise = privateSessionClearPromise.catch(function () {}).then(async function () {
    // console.log('[private-partition] clearing session data for', partition)
    const privateSession = session.fromPartition(partition)

    await privateSession.clearStorageData({
      storages: ['cookies', 'filesystem', 'localstorage', 'websql', 'serviceworkers', 'cachestorage', 'indexdb']
    })
    await privateSession.clearCache()
    await privateSession.clearHostResolverCache()
    await privateSession.clearAuthCache()

    const allowlist = insecureCertAllowlist.get(privateSession)
    if (allowlist) {
      allowlist.clear()
    }

    // console.log('[private-partition] cleared session data for', partition)
  }).catch(function (err) {
    console.warn('failed to clear private browsing session data for', partition, err)
  })

  return privateSessionClearPromise
}

function clearAllPrivatePartitionData () {
  const partitionsPath = path.join(app.getPath('userData'), 'Partitions')

  if (!fs.existsSync(partitionsPath)) {
    return Promise.resolve()
  }

  const privatePartitions = fs.readdirSync(partitionsPath, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith(privateViewPartitionPrefix.replace('persist:', '')))
    .map(entry => privateViewPartitionPrefix + entry.name.replace(/^private-/, ''))

  // if (privatePartitions.length > 0) {
  //   console.log('[private-partition] startup cleanup found partitions', privatePartitions)
  // }

  return privatePartitions.reduce(function (promise, partition) {
    return promise.then(function () {
      return clearPrivateViewSessionData(partition)
    })
  }, Promise.resolve())
}

function createView (existingViewId, id, webPreferences, boundsString, events) {
  if (viewMap[id]) {
    console.warn("View already exists for " + id)
    return viewMap[id]
  }

  const viewPrefs = Object.assign({}, getDefaultViewWebPreferences(), webPreferences)

  viewStateMap[id] = {
    loadedInitialURL: false,
    hasJS: viewPrefs.javascript, // need this later to see if we should swap the view for a JS-enabled one
    privatePartition: isPrivateViewPartition(viewPrefs.partition) ? viewPrefs.partition : null
  }

  // if (viewStateMap[id].privatePartition) {
  //   console.log('[private-partition] create view', id, 'partition', viewStateMap[id].privatePartition, 'existingViewId', existingViewId || null)
  // }

  let view
  if (existingViewId && temporaryPopupViews[existingViewId]) {
    view = temporaryPopupViews[existingViewId]
    delete temporaryPopupViews[existingViewId]

    // the initial URL has already been loaded, so set the background color
    view.setBackgroundColor('#fff')
    viewStateMap[id].loadedInitialURL = true
  } else {
    // the popup view may already be gone (e.g. closed before the UI handled
    // did-create-popup), so fall back to creating a fresh view
    view = createWebContentsView(viewPrefs)
  }

  // fix for MaxListenersExceededWarning
  view.webContents.setMaxListeners(20)

  // ensure events are unique
  const uniqueEvents = Array.from(new Set(events))

  uniqueEvents.forEach(function (event) {
    view.webContents.on(event, function (e) {
      var args = Array.prototype.slice.call(arguments).slice(1)

      const eventTarget = getWindowFromViewContents(view.webContents) || windows.getCurrent()

      if (!eventTarget) {
        //this can happen during shutdown - windows can be destroyed before the corresponding views, and the view can emit an event during that time
        return
      }

      getWindowWebContents(eventTarget).send('view-event', {
        tabId: id,
        event: event,
        args: args
      })
    })
  })

  view.webContents.on('select-bluetooth-device', function (event, deviceList, callback) {
    event.preventDefault()
    callback('')
  })

  view.webContents.on('devtools-open-url', function (event, url) {
    if (!url) {
      return
    }

    event.preventDefault()

    const eventTarget = getWindowFromViewContents(view.webContents) || windows.getCurrent()

    if (!eventTarget) {
      // this can happen during shutdown
      return
    }

    getWindowWebContents(eventTarget).send('view-event', {
      tabId: id,
      event: 'new-tab',
      args: [url, true]
    })
  })

  view.webContents.setWindowOpenHandler(function (details) {
    if (details.url && !filterPopups(details.url)) {
      return {
        action: 'deny'
      }
    }

    /*
      Opening a popup with window.open() generally requires features to be set
      So if there are no features, the event is most likely from clicking on a link, which should open a new tab.
      Clicking a link can still have a "new-window" or "foreground-tab" disposition depending on which keys are pressed
      when it is clicked.
      (https://github.com/minbrowser/min/issues/1835)
    */
    if (details.url && details.url !== 'about:blank' && !details.features) {
      const eventTarget = getWindowFromViewContents(view.webContents) || windows.getCurrent()

      getWindowWebContents(eventTarget).send('view-event', {
        tabId: id,
        event: 'new-tab',
        args: [details.url, !(details.disposition === 'background-tab')]
      })
      return {
        action: 'deny'
      }
    }

    return {
      action: 'allow',
      createWindow: function (options) {
        const view = createWebContentsView(getDefaultViewWebPreferences(), options.webContents)

        var popupId = Math.random().toString()
        temporaryPopupViews[popupId] = view

        const eventTarget = getWindowFromViewContents(view.webContents) || windows.getCurrent()

        getWindowWebContents(eventTarget).send('view-event', {
          tabId: id,
          event: 'did-create-popup',
          args: [popupId, details.url]
        })

        return view.webContents
      }
    }
  })

  view.webContents.on('ipc-message', function (e, channel, data) {
    var senderURL
    try {
      senderURL = e.senderFrame.url
    } catch (err) {
      // https://github.com/minbrowser/min/issues/2052
      console.warn('dropping message because senderFrame is destroyed', channel, data, err)
      return
    }

    const eventTarget = getWindowFromViewContents(view.webContents) || windows.getCurrent()

    if (!eventTarget) {
      //this can happen during shutdown - windows can be destroyed before the corresponding views, and the view can emit an event during that time
      return
    }

    getWindowWebContents(eventTarget).send('view-ipc', {
      id: id,
      name: channel,
      data: data,
      frameId: e.frameId,
      frameURL: senderURL
    })
  })

  // Open a login prompt when site asks for http authentication
  view.webContents.on('login', (event, authenticationResponseDetails, authInfo, callback) => {
    if (authInfo.scheme !== 'basic') { // Only for basic auth
      return
    }
    event.preventDefault()
    var title = l('loginPromptTitle').replace('%h', authInfo.host)
    createPrompt({
      text: title,
      values: [{ placeholder: l('username'), id: 'username', type: 'text' },
        { placeholder: l('password'), id: 'password', type: 'password' }],
      ok: l('dialogConfirmButton'),
      cancel: l('dialogSkipButton'),
      width: 400,
      height: 200
    }, function (result) {
      // resend request with auth credentials
      callback(result.username, result.password)
    })
  })

  // show an "open in app" prompt for external protocols

  function handleExternalProtocol (e, url, isInPlace, isMainFrame, frameProcessId, frameRoutingId) {
    var knownProtocols = ['http', 'https', 'file', 'min', 'about', 'data', 'javascript', 'chrome'] // TODO anything else?
    if (!knownProtocols.includes(url.split(':')[0])) {
      if (e && e.preventDefault) {
        e.preventDefault()
      }

      var externalApp = app.getApplicationNameForProtocol(url)
      if (externalApp) {
        const sourceURL = getExternalProtocolSourceURL(e, url, view.webContents)
        if (shouldAutoOpenExternalProtocol(sourceURL, url)) {
          electron.shell.openExternal(url)
          return
        }

        var sanitizedName = externalApp.replace(/[^a-zA-Z0-9.]/g, '')
        if (globalLaunchRequests < 2) {
          globalLaunchRequests++
          setTimeout(function () {
            globalLaunchRequests--
          }, 20000)

          const sourceDisplay = getExternalProtocolSourceDisplay(sourceURL)
          const localizedPrompt = l('externalProtocolWantsToOpen')
          const promptTemplate = typeof localizedPrompt === 'string' ? localizedPrompt : '%h wants to open "%s".'

          electron.dialog.showMessageBox({
            type: 'question',
            buttons: [
              formatExternalAppPromptText('externalProtocolOpenApp', 'Open "%s"', sanitizedName),
              formatExternalAppPromptText('externalProtocolAlwaysOpenApp', 'Always open "%s"', sanitizedName),
              l('dialogSkipButton') || 'Cancel'
            ],
            defaultId: 0,
            cancelId: 2,
            message: promptTemplate.replace('%h', sourceDisplay).replace('%s', sanitizedName)
          }).then(function (result) {
            if (result.response === 1) {
              saveAutoOpenExternalProtocolPreference(sourceURL, url)
            }

            if (result.response === 0 || result.response === 1) {
              electron.shell.openExternal(url)
            }
          })
        }
      }
    }
  }

  view.webContents.on('did-start-navigation', handleExternalProtocol)
  /*
  It's possible for an HTTP request to redirect to an external app link
  (primary use case for this is OAuth from desktop app > browser > back to app)
  and did-start-navigation isn't (always?) emitted for redirects, so we need this handler as well
  */
  view.webContents.on('will-redirect', handleExternalProtocol)

  /*
  the JS setting can only be set when the view is created, so swap the view on navigation if the setting value changed
  This can occur if the user manually changed the setting, or if we are navigating between an internal page (always gets JS)
  and an external one
  */
  view.webContents.on('did-start-navigation', function (event) {
    if (event.isMainFrame && !event.isSameDocument) {
      const hasJS = viewStateMap[id].hasJS
      const shouldHaveJS = (!(settings.get('filtering')?.contentTypes?.includes('script'))) || event.url.startsWith('min://')
      if (hasJS !== shouldHaveJS) {
        setTimeout(function () {
          view.webContents.stop()
          const currentWindow = getWindowFromViewContents(view.webContents)
          destroyView(id)
          const newView = createView(existingViewId, id, Object.assign({}, webPreferences, { javascript: shouldHaveJS }), boundsString, events)
          loadURLInView(id, event.url, currentWindow)

          if (currentWindow) {
            setView(id, getWindowWebContents(currentWindow))
            focusView(id)
          }
        }, 0)
      }
    }
  })

  view.setBounds(JSON.parse(boundsString))

  viewMap[id] = view

  return view
}

function destroyView (id) {
  const view = viewMap[id]
  if (!view) {
    return
  }

  const privatePartition = viewStateMap[id] && viewStateMap[id].privatePartition

  // if (privatePartition) {
  //   console.log('[private-partition] destroy view', id, 'partition', privatePartition)
  // }

  windows.getAll().forEach(function (window) {
    if (windows.getState(window).selectedView === id) {
      window.getContentView().removeChildView(view)
      windows.getState(window).selectedView = null
    }
  })

  // WebContentsView.webContents becomes undefined once the underlying
  // webContents is destroyed (e.g. a window.open() popup closed by the page).
  // Guard here so closing a window with such a tab doesn't throw
  // "Cannot read properties of undefined (reading 'destroy')".
  if (view.webContents && !view.webContents.isDestroyed()) {
    view.webContents.destroy()
  }

  delete viewMap[id]
  delete viewStateMap[id]

  if (privatePartition) {
    clearPrivateViewSessionData(privatePartition)
  }
}

function destroyAllViews () {
  for (const id in viewMap) {
    destroyView(id)
  }
}

function setView (id, senderContents) {
  const win = windows.windowFromContents(senderContents).win

  // changing views can cause flickering, so we only want to call it if the view is actually changing
  // see https://github.com/minbrowser/min/issues/1966
  if (windows.getState(win).selectedView !== viewMap[id]) {
    //remove all prior views
    win.getContentView().children.slice(1).forEach(child => win.getContentView().removeChildView(child))
    if (viewStateMap[id].loadedInitialURL) {
      win.getContentView().addChildView(viewMap[id])
    } else {
      win.getContentView().removeChildView(viewMap[id])
    }
    windows.getState(win).selectedView = id
  }
}

function setBounds (id, bounds) {
  if (viewMap[id]) {
    viewMap[id].setBounds(bounds)
  }
}

function focusView (id) {
  // empty views can't be focused because they won't propogate keyboard events correctly, see https://github.com/minbrowser/min/issues/616
  // also, make sure the view exists, since it might not if the app is shutting down
  if (viewMap[id]?.webContents && (viewMap[id].webContents.getURL() !== '' || viewMap[id].webContents.isLoading())) {
    viewMap[id].webContents.focus()
    return true
  } else if (getWindowFromViewContents(viewMap[id]?.webContents)) {
    getWindowWebContents(getWindowFromViewContents(viewMap[id]?.webContents)).focus()
    return true
  }
}

function hideCurrentView (senderContents) {
  const win = windows.windowFromContents(senderContents).win
  const currentId = windows.getState(win).selectedView
  if (currentId) {
    win.getContentView().removeChildView(viewMap[currentId])
    windows.getState(win).selectedView = null
    if (win.isFocused()) {
      getWindowWebContents(win).focus()
    }
  }
}

function getView (id) {
  return viewMap[id]
}

function getTabIDFromWebContents (contents) {
  for (var id in viewMap) {
    if (viewMap[id].webContents === contents) {
      return id
    }
  }
}

function getWindowFromViewContents (webContents) {
  const viewId = Object.keys(viewMap).find(id => viewMap[id].webContents === webContents)
  return windows.getAll().find(win => windows.getState(win).selectedView === viewId)
}

// Allow user to proceed past invalid/unknown TLS certs for a specific origin (Chrome-style "Proceed (unsafe)").
app.on('certificate-error', function (event, contents, url, error, certificate, callback) {
  const origin = getHTTPSOrigin(url)

  // Default: block. If the user explicitly allowed this origin for this session, proceed.
  const allowed = !!(origin && contents?.session && isOriginAllowedForSession(contents.session, origin))

  event.preventDefault()
  callback(allowed)
})

ipc.on('proceedInsecure', function (e, data) {
  // Only allow requests coming from internal pages.
  const senderURL = e?.senderFrame?.url || ''
  if (!senderURL.startsWith('min://')) {
    return
  }

  const targetURL = data && (data.url || data)
  const origin = getHTTPSOrigin(targetURL)
  if (!origin) {
    return
  }

  const ses = e.sender?.session
  const allowSet = getAllowlistForSession(ses)
  if (!allowSet) {
    return
  }
  allowSet.add(origin)

  const tabId = getTabIDFromWebContents(e.sender)
  if (!tabId || !viewMap[tabId]) {
    return
  }

  const win = getWindowFromViewContents(e.sender)
  loadURLInView(tabId, targetURL, win)
})

ipc.on('createView', function (e, args) {
  createView(args.existingViewId, args.id, args.webPreferences, args.boundsString, args.events)
})

ipc.on('destroyView', function (e, id) {
  destroyView(id)
})

ipc.on('destroyAllViews', function () {
  destroyAllViews()
})

ipc.on('setView', function (e, args) {
  setView(args.id, e.sender)
  setBounds(args.id, args.bounds)
  if (args.focus && BrowserWindow.fromWebContents(e.sender) && BrowserWindow.fromWebContents(e.sender).isFocused()) {
    const couldFocus = focusView(args.id)
    if (!couldFocus) {
      e.sender.focus()
    }
  }
})

ipc.on('setBounds', function (e, args) {
  setBounds(args.id, args.bounds)
})

ipc.on('focusView', function (e, id) {
  focusView(id)
})

ipc.on('hideCurrentView', function (e) {
  hideCurrentView(e.sender)
})

function loadURLInView (id, url, win) {
  // wait until the first URL is loaded to set the background color so that new tabs can use a custom background
  if (!viewStateMap[id].loadedInitialURL) {
    // Give the site a chance to display something before setting the background, in case it has its own dark theme
    viewMap[id].webContents.once('dom-ready', function() {
      viewMap[id].setBackgroundColor('#fff')
    })
    // If the view has no URL, it won't be attached yet
    if (win && id === windows.getState(win).selectedView) {
      win.getContentView().addChildView(viewMap[id])
    }
  }
  viewMap[id].webContents.loadURL(url)
  viewStateMap[id].loadedInitialURL = true
}

async function emptyCacheAndReloadView (id) {
  const view = viewMap[id]
  if (!view || !view.webContents || view.webContents.isDestroyed()) {
    return false
  }

  const { webContents } = view
  const debuggerInstance = webContents.debugger
  let attachedHere = false

  try {
    if (!debuggerInstance.isAttached()) {
      debuggerInstance.attach('1.3')
      attachedHere = true
    }

    await debuggerInstance.sendCommand('Network.enable')
    await debuggerInstance.sendCommand('Network.clearBrowserCache')

    try {
      await debuggerInstance.sendCommand('Network.setBypassServiceWorker', { bypass: true })
    } catch (e) {
      // Older Chromium builds may not support service-worker bypass here.
    }

    await debuggerInstance.sendCommand('Network.setCacheDisabled', { cacheDisabled: true })

    const didStopLoading = new Promise((resolve) => {
      webContents.once('did-stop-loading', resolve)
    })

    await debuggerInstance.sendCommand('Page.reload', { ignoreCache: true })
    await didStopLoading

    return true
  } finally {
    if (!webContents.isDestroyed() && debuggerInstance.isAttached()) {
      try {
        await debuggerInstance.sendCommand('Network.setCacheDisabled', { cacheDisabled: false })
      } catch (e) {}

      try {
        await debuggerInstance.sendCommand('Network.setBypassServiceWorker', { bypass: false })
      } catch (e) {}

      try {
        await debuggerInstance.sendCommand('Network.disable')
      } catch (e) {}

      if (attachedHere) {
        try {
          debuggerInstance.detach()
        } catch (e) {}
      }
    }
  }
}

ipc.on('loadURLInView', function (e, args) {
  const win = windows.windowFromContents(e.sender)?.win
  loadURLInView(args.id, args.url, win)
})

ipc.handle('emptyCacheAndHardReload', function (e, id) {
  return emptyCacheAndReloadView(id)
})

ipc.on('callViewMethod', function (e, data) {
  var error, result
  try {
    var webContents = viewMap[data.id].webContents
    var target = webContents
    var propertyName = data.method

    if (typeof data.method === 'string' && data.method.includes('.')) {
      const parts = data.method.split('.')
      propertyName = parts.pop()
      parts.forEach(function (part) {
        target = target && target[part]
      })
    }

    if (!target) {
      throw new Error('invalid target for method: ' + data.method)
    }

    var methodOrProp = target[propertyName]
    if (methodOrProp instanceof Function) {
      // call function
      result = methodOrProp.apply(target, data.args)
    } else {
      // set property
      if (data.args && data.args.length > 0) {
        target[propertyName] = data.args[0]
      }
      // read property
      result = methodOrProp
    }
  } catch (e) {
    error = e
  }
  if (result instanceof Promise) {
    result.then(function (result) {
      if (data.callId) {
        e.sender.send('async-call-result', { callId: data.callId, error: null, result })
      }
    })
    result.catch(function (error) {
      if (data.callId) {
        e.sender.send('async-call-result', { callId: data.callId, error, result: null })
      }
    })
  } else if (data.callId) {
    e.sender.send('async-call-result', { callId: data.callId, error, result })
  }
})

ipc.handle('getNavigationHistory', function (e, id) {
  if (!viewMap[id]?.webContents) {
    return null
  }
  const entries = []
  const activeIndex = viewMap[id].webContents.navigationHistory.getActiveIndex()
  const size = viewMap[id].webContents.navigationHistory.length()

  for (let i = 0; i < size; i++) {
    entries.push(viewMap[id].webContents.navigationHistory.getEntryAtIndex(i))
  }

  return {
    activeIndex,
    entries
  }
})

ipc.on('getCapture', function (e, data) {
  var view = viewMap[data.id]
  if (!view?.webContents) {
    // view could have been destroyed
    return
  }

  const bounds = view.getBounds()
  const win = getWindowFromViewContents(view.webContents)
  let scaleFactor = 1
  if (win) {
    scaleFactor = electron.screen.getDisplayMatching(win.getBounds()).scaleFactor
  } else {
    scaleFactor = electron.screen.getPrimaryDisplay().scaleFactor
  }

  view.webContents.capturePage({
    x: 0,
    y: 0,
    width: Math.round(bounds.width * scaleFactor),
    height: Math.round(bounds.height * scaleFactor)
  }).then(function (img) {
    if (img.isEmpty()) {
      e.sender.send('captureDataFailed', data.id)
      return
    }
    const resized = img.resize({ width: data.width, height: data.height, quality: 'best' })
    e.sender.send('captureData', { id: data.id, url: resized.toDataURL() })
  }).catch(function (err) {
    console.warn('capturePage failed', err)
    e.sender.send('captureDataFailed', data.id)
  })
})

ipc.on('saveViewCapture', function (e, data) {
  var view = viewMap[data.id]
  if (!view) {
    // view could have been destroyed
    return
  }

  const bounds = view.getBounds()
  const win = getWindowFromViewContents(view.webContents)
  let scaleFactor = 1
  if (win) {
    scaleFactor = electron.screen.getDisplayMatching(win.getBounds()).scaleFactor
  } else {
    scaleFactor = electron.screen.getPrimaryDisplay().scaleFactor
  }

  view.webContents.capturePage({
    x: 0,
    y: 0,
    width: Math.round(bounds.width * scaleFactor),
    height: Math.round(bounds.height * scaleFactor)
  }).then(function (image) {
    view.webContents.downloadURL(image.toDataURL())
  }).catch(function (err) {
    console.warn('saveViewCapture failed', err)
  })
})

global.getView = getView

app.once('ready', function () {
  clearAllPrivatePartitionData()
})
