const webviews = require('webviews.js')
const settings = require('util/settings/settings.js')

const tabDiscarder = {
  discardTimeout: 20 * 60 * 1000, // 20 minutes default
  minTabCount: 3, // Don't discard if there are few tabs
  checkInterval: 60 * 1000, // Check every minute

  initialize: function () {
    setInterval(() => {
      if (settings.get('enableTabDiscarding') !== false) {
        tabDiscarder.checkAndDiscard()
      }
    }, tabDiscarder.checkInterval)
  },

  checkAndDiscard: function () {
    const timeout = settings.get('tabDiscardTimeout') || tabDiscarder.discardTimeout
    const now = Date.now()
    const candidates = []
    let liveViews = 0

    tasks.forEach(task => {
      const selectedTabId = task.tabs.getSelected()
      // a task that is shown in any window (not only this one) keeps its selected tab
      const isShown = !!task.selectedInWindow

      task.tabs.forEach(tab => {
        if (!tab.hasWebContents) {
          return
        }
        liveViews++

        if (isShown && tab.id === selectedTabId) {
          return
        }

        // Don't discard tabs with audio, empty tabs, or internal pages (light, and may have state we don't save)
        if (tab.hasAudio || !tab.url || tab.url.startsWith('min://')) {
          return
        }

        if (now - tab.lastActivity > timeout) {
          candidates.push(tab)
        }
      })
    })

    // discard the longest-inactive tabs first, but always keep a minimum number of live views across all tasks
    candidates.sort((a, b) => a.lastActivity - b.lastActivity)
    for (const tab of candidates) {
      if (liveViews <= tabDiscarder.minTabCount) {
        break
      }
      console.log('Discarding tab', tab.id, tab.url)
      webviews.destroy(tab.id)
      liveViews--
    }
  }
}

module.exports = tabDiscarder
