var defaultFilteringSettings = {
  blockingLevel: 1,
  contentTypes: [],
  exceptionDomains: []
}

var enabledFilteringOptions = {
  blockingLevel: 0,
  contentTypes: [], // script, image
  exceptionDomains: []
}

const globalParamsToRemove = [
  // microsoft
  'msclkid',
  // google
  'gclid',
  'dclid',
  // facebook
  'fbclid',
  // yandex
  'yclid',
  '_openstat',
  // adobe
  'icid',
  // instagram
  'igshid',
  // mailchimp
  'mc_eid'
]
const siteParamsToRemove = {
  'www.amazon.com': [
    '_ref',
    'ref_',
    'pd_rd_r',
    'pd_rd_w',
    'pf_rd_i',
    'pf_rd_m',
    'pf_rd_p',
    'pf_rd_r',
    'pf_rd_s',
    'pf_rd_t',
    'pd_rd_wg'
  ],
  'www.ebay.com': [
    '_trkparms'
  ]
}

// for tracking the number of blocked requests
var unsavedBlockedRequests = 0

setInterval(function () {
  if (unsavedBlockedRequests > 0) {
    var current = settings.get('filteringBlockedCount')
    if (!current) {
      current = 0
    }
    settings.set('filteringBlockedCount', current + unsavedBlockedRequests)
    unsavedBlockedRequests = 0
  }
}, 60000)

/*
Request matching uses @ghostery/adblocker, whose engine is compact and can be loaded from a
serialized cache (no re-parsing of the ~100k filters on every start, far less memory than the
object-per-filter structures built by the older parser).

That engine drops $popup rules, so those few rules (about 4k) are kept in the older parser and
are used only by filterPopups().
*/

// electron resource types -> @ghostery/adblocker request types
// electron: https://github.com/electron/electron/blob/34c4c8d5088fa183f56baea28809de6f2a427e02/shell/browser/net/atom_network_delegate.cc#L30
// resource types that are not listed here were never matched against the filter list, and still aren't
var ghosteryRequestTypeMap = {
  subFrame: 'sub_frame',
  stylesheet: 'stylesheet',
  script: 'script',
  image: 'image',
  object: 'object',
  xhr: 'xmlhttprequest',
  other: 'other'
}

var parser = require('./ext/abp-filter-parser-modified/abp-filter-parser.js')
var popupFilterData = {} // parsed $popup rules only
var filterEngine = null // @ghostery/adblocker engine, null until loaded (or when blocking is disabled)
var filterLoadId = 0 // incremented whenever the list is (re)initialized or released, so stale async loads are ignored
var ghosteryAdblocker = null

// bump this when the way the engine is built (parse options, which rules go into the popup list, ...) changes
const FILTER_CACHE_VERSION = 1

// loaded lazily so the module isn't loaded at all while blocking is disabled
function getGhosteryAdblocker () {
  if (!ghosteryAdblocker) {
    ghosteryAdblocker = require('@ghostery/adblocker')
  }
  return ghosteryAdblocker
}

function getFilterSources () {
  return [
    path.join(__dirname, 'ext/filterLists/easylist+easyprivacy-noelementhiding.txt'),
    path.join(__dirname, 'ext/filterLists/minFilters.txt'),
    path.join(app.getPath('userData'), 'customFilters.txt')
  ]
}

function statOrNull (file) {
  return fs.promises.stat(file).then(
    stat => ({ size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) }),
    () => null
  )
}

function readTextOrNull (file) {
  return fs.promises.readFile(file, 'utf8').catch(() => null)
}

async function writeFileAtomically (file, data) {
  const tmpFile = file + '.tmp'
  await fs.promises.writeFile(tmpFile, data)
  await fs.promises.rename(tmpFile, file)
}

// keeps only the rules that have the $popup option (including exceptions like @@||example.com^$popup)
const popupRuleRegex = /\$(?:[^$]*,)?popup(?:,|$)/

function extractPopupRules (text) {
  return text.split('\n').filter(line => line.includes('popup') && popupRuleRegex.test(line)).join('\n')
}

async function loadFilterEngine () {
  const { FiltersEngine } = getGhosteryAdblocker()

  const sources = getFilterSources()
  const sourceStats = await Promise.all(sources.map(statOrNull))
  const cacheKey = JSON.stringify({ version: FILTER_CACHE_VERSION, sources: sourceStats })

  const cacheDir = path.join(app.getPath('userData'), 'filterCache')
  const keyFile = path.join(cacheDir, 'key.json')
  const engineFile = path.join(cacheDir, 'engine.bin')
  const popupFile = path.join(cacheDir, 'popupRules.txt')

  // fast path: the filter files haven't changed since the engine was serialized
  try {
    const cachedKey = await fs.promises.readFile(keyFile, 'utf8')
    if (cachedKey === cacheKey) {
      const [engineData, popupText] = await Promise.all([
        fs.promises.readFile(engineFile),
        fs.promises.readFile(popupFile, 'utf8')
      ])
      const engine = FiltersEngine.deserialize(new Uint8Array(engineData.buffer, engineData.byteOffset, engineData.byteLength))
      return { engine, popupText }
    }
  } catch (e) {
    // no cache yet, an incomplete cache, or one written by a different engine version: rebuild it below
  }

  // slow path: parse the lists (only happens on first run and when a list changes)
  const texts = await Promise.all(sources.map(readTextOrNull))
  const combined = texts.filter(text => text).join('\n').replace(/\r\n?/g, '\n')
  const engine = FiltersEngine.parse(combined, { loadCosmeticFilters: false })
  const popupText = extractPopupRules(combined)

  // write the cache in the background; the key goes last so a half-written cache is never used
  fs.promises.mkdir(cacheDir, { recursive: true })
    .then(() => writeFileAtomically(engineFile, engine.serialize()))
    .then(() => writeFileAtomically(popupFile, popupText))
    .then(() => writeFileAtomically(keyFile, cacheKey))
    .catch(e => console.warn('failed to write filter cache', e))

  return { engine, popupText }
}

function initFilterList () {
  // discard old data if the list is being re-initialized
  filterEngine = null
  popupFilterData = {}
  const loadId = ++filterLoadId

  loadFilterEngine().then(function (result) {
    if (loadId !== filterLoadId) {
      return // blocking was disabled or the list was re-initialized while this was loading
    }
    filterEngine = result.engine
    parser.parse(result.popupText, popupFilterData)
  }).catch(function (e) {
    console.warn('failed to load filter list', e)
  })
}

// frees the memory used by the filter list while blocking is disabled
function releaseFilterList () {
  filterLoadId++
  filterEngine = null
  popupFilterData = {}
}

function requestMatchesFilters (details, pageURL) {
  const type = ghosteryRequestTypeMap[details.resourceType]
  if (!filterEngine || !type) {
    return false
  }

  try {
    const { Request } = getGhosteryAdblocker()
    return filterEngine.match(Request.fromRawDetails({ url: details.url, sourceUrl: pageURL || '', type: type })).match
  } catch (e) {
    // never leave a request hanging because of a matching error
    console.warn('filter matching failed', e)
    return false
  }
}

function removeWWW (domain) {
  return domain.replace(/^www\./i, '')
}

function requestIsThirdParty (baseDomain, requestURL) {
  baseDomain = removeWWW(baseDomain)
  var requestDomain = removeWWW(parser.getUrlHost(requestURL))

  return !(parser.isSameOriginHost(baseDomain, requestDomain) || parser.isSameOriginHost(requestDomain, baseDomain))
}

function requestDomainIsException (domain) {
  return enabledFilteringOptions.exceptionDomains.includes(removeWWW(domain))
}

function filterPopups (url) {
  if (!/^https?:\/\//i.test(url)) {
    return true
  }

  const domain = parser.getUrlHost(url)
  if (enabledFilteringOptions.blockingLevel > 0 && !requestDomainIsException(domain)) {
    if (
      enabledFilteringOptions.blockingLevel === 2 ||
      (enabledFilteringOptions.blockingLevel === 1 && requestIsThirdParty(domain, url))
    ) {
      if (parser.matches(popupFilterData, url, { domain: domain, elementType: 'popup' })) {
        unsavedBlockedRequests++
        return false
      }
    }
  }

  return true
}

function removeTrackingParams (url) {
  try {
    var urlObj = new URL(url)
    for (const param of urlObj.searchParams) {
      if (globalParamsToRemove.includes(param[0]) ||
        (siteParamsToRemove[urlObj.hostname] &&
          siteParamsToRemove[urlObj.hostname].includes(param[0]))) {
        urlObj.searchParams.delete(param[0])
      }
    }
    return urlObj.toString()
  } catch (e) {
    console.warn(e)
    return url
  }
}

function handleRequest (details, callback) {
  /* eslint-disable standard/no-callback-literal */

  // webContentsId may not exist if this request is a mainFrame or subframe
  let domain, pageURL
  if (details.webContentsId) {
    pageURL = webContents.fromId(details.webContentsId).getURL()
    domain = parser.getUrlHost(pageURL)
  }

  const isExceptionDomain = domain && requestDomainIsException(domain)

  const modifiedURL = (enabledFilteringOptions.blockingLevel > 0 && !isExceptionDomain) ? removeTrackingParams(details.url) : details.url

  if (!(details.url.startsWith('http://') || details.url.startsWith('https://')) || details.resourceType === 'mainFrame') {
    callback({
      cancel: false,
      requestHeaders: details.requestHeaders,
      redirectURL: (modifiedURL !== details.url) ? modifiedURL : undefined
    })
    return
  }

  // block javascript and images if needed

  if (enabledFilteringOptions.contentTypes.length > 0) {
    for (var i = 0; i < enabledFilteringOptions.contentTypes.length; i++) {
      if (details.resourceType === enabledFilteringOptions.contentTypes[i]) {
        callback({
          cancel: true,
          requestHeaders: details.requestHeaders
        })
        return
      }
    }
  }

  if (enabledFilteringOptions.blockingLevel > 0 && !isExceptionDomain) {
    if (
      (enabledFilteringOptions.blockingLevel === 1 && (!domain || requestIsThirdParty(domain, details.url))) ||
      (enabledFilteringOptions.blockingLevel === 2)
    ) {
      // by doing this check second, we can skip checking same-origin requests if only third-party blocking is enabled
      if (requestMatchesFilters(details, pageURL)) {
        unsavedBlockedRequests++

        callback({
          cancel: true,
          requestHeaders: details.requestHeaders
        })
        return
      }
    }
  }

  callback({
    cancel: false,
    requestHeaders: details.requestHeaders,
    redirectURL: (modifiedURL !== details.url) ? modifiedURL : undefined
  })
  /* eslint-enable standard/no-callback-literal */
}

function setFilteringSettings (settings) {
  if (!settings) {
    settings = {}
  }

  for (var key in defaultFilteringSettings) {
    if (settings[key] === undefined) {
      settings[key] = defaultFilteringSettings[key]
    }
  }

  if (settings.blockingLevel > 0 && !(enabledFilteringOptions.blockingLevel > 0)) { // we're enabling tracker filtering
    initFilterList()
  } else if (!(settings.blockingLevel > 0) && enabledFilteringOptions.blockingLevel > 0) { // we're disabling it
    releaseFilterList()
  }

  enabledFilteringOptions.contentTypes = settings.contentTypes
  enabledFilteringOptions.blockingLevel = settings.blockingLevel
  enabledFilteringOptions.exceptionDomains = settings.exceptionDomains.map(d => removeWWW(d))
}

function registerFiltering (ses) {
  ses.webRequest.onBeforeRequest(handleRequest)
}

app.once('ready', function () {
  registerFiltering(session.defaultSession)
})

app.on('session-created', registerFiltering)

settings.listen('filtering', function (value) {
  // migrate from old settings (<v1.9.0)
  if (value && typeof value.trackers === 'boolean') {
    if (value.trackers === true) {
      value.blockingLevel = 2
    } else if (value.trackers === false) {
      value.blockingLevel = 0
    }
    delete value.trackers
    settings.set('filtering', value)
  }

  setFilteringSettings(value)
})
