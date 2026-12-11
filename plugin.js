/**
 * company-map: "Mapa firmy" as a page of the Hermes app (left menu → Mapa firmy).
 *
 * What it does
 *   - Shows the cockpit of the whole company (built on the Hermes server from live data) in a
 *     sandboxed frame.
 *   - Keeps the map on screen while the user talks to Hermes: a click on a conversation, or on
 *     "Nová konverzace", opens the chat in the main area and puts the map beside it (a tile on the
 *     left). The map can also be put there by hand: the "Vedle chatu" button, ⌘K → "Mapa firmy vedle
 *     chatu", or the app's own right-click → "Open in split" on the menu item.
 *   - Keeps it fresh: while a map is on screen it asks the server to rebuild the data when they are
 *     older than the server's limit; the frame reloads on new data and keeps its zoom, position and
 *     open side panel.
 *   - Hands the frame the list of conversations (read live from the server every minute and after each
 *     finished reply) and tells it which conversation is open, so the map shows them at each area and
 *     thing and marks the open one.
 *   - Acts for the frame, which cannot leave its sandbox: opens a conversation, starts a new one with
 *     the context of a thing already written into the message box, opens an Odoo link in the browser,
 *     and shows the frame's first script error as a toast.
 *
 * Several copies of the map can be on screen at once (the full page, a tile beside the chat); every
 * copy has its own frame and all of them share the data, the timers and the remembered place.
 *
 * Data: the plugin's own backend on the Hermes server (~/.hermes/plugins/company-map)
 *   GET /page · GET /chats · GET /status · POST /refresh {force}
 * The page itself comes from /home/hermes/mapa-firmy/navrhy/kokpit.html on the server.
 *
 * Install on the machine that runs the desktop app:
 *   ~/.hermes/desktop-plugins/company-map/plugin.js
 * Master copy: /home/hermes/mapa-firmy/app/plugin.js on the Hermes server.
 * Test without the app: node /home/hermes/mapa-firmy/app/test_plugin.mjs
 *
 * Plain ESM, loaded uncompiled: UI is jsx() calls. Only @hermes/plugin-sdk, react and
 * react/jsx-runtime may be imported.
 */

import { Button, host, PALETTE_AREA, ROUTES_AREA, SIDEBAR_NAV_AREA } from '@hermes/plugin-sdk'
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'company-map'
const ROUTE = '/mapa-firmy'
const CHAT_ROUTE = '/' // the main area with a chat in it
const BESIDE_ID = 'company-map-beside' // the map as a tile beside the chat
const BESIDE_SIDE = 'left'
const BESIDE_MIN_WIDTH = '26rem'
const BOOT_MARK = '<!--__HOST_BOOT__-->' // placeholder in the page where the frame's token is written
const ODOO_PREFIX = 'https://odoo.cockyna.cz/' // the only links the frame may ask to open
const CHATS_EVERY_MS = 60_000
const CHATS_AFTER_REPLY_MS = 6_000 // just past the server's own cache of the list
const REFRESH_CHECK_MS = 600_000 // ask whether the data got older than the server's limit
const STATUS_POLL_MS = 4_000 // while a rebuild runs
const DRAFT_RETRY_MS = 150 // the new chat's message box needs a moment to appear
const DRAFT_TRIES = 20
const PANEL_KINDS = ['sub', 'item', 'problems', 'chats'] // side panels the frame may ask to have reopened
const PANEL_TEXT_MAX = 120
const TIME_ZONE = 'Europe/Prague'

// ── state shared by every copy of the map ────────────────────────────────────

let rest = null // ctx.rest, set in register()
let os = null // ctx.os
const token = Math.random().toString(36).slice(2) + Date.now().toString(36) // proves a message comes from our frame
const store = { html: null, dataAt: null, building: false, error: null, loading: true }
const listeners = new Set()
let version = 0
const frames = new Map() // mounted <iframe> → { ready, errorShown }
let mounts = 0 // copies of the map on screen
let chats = null // last conversations payload
let chatsErrorShown = false // one toast per outage is enough
let place = { view: null, layer: null, panel: null } // where the user is on the map; written into every new frame
let statusTimer = null
let chatsTimer = null
let refreshTimer = null
let replyTimer = null
let stopWatchingActive = null
let closeBeside = null // closes our tile beside the chat; null while there is none

function emit(patch) {
  Object.assign(store, patch)
  version++
  listeners.forEach(fn => fn())
}

function subscribe(fn) {
  listeners.add(fn)

  return () => listeners.delete(fn)
}

function getVersion() {
  return version
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

// ── server ───────────────────────────────────────────────────────────────────

async function call(path, options) {
  const answer = await rest(path, options)

  if (!answer || answer.ok === false) {
    throw new Error((answer && answer.error) || 'server neodpověděl')
  }

  return answer
}

async function loadPage() {
  try {
    const page = await call('/page')

    emit({ html: page.html, dataAt: page.data_at, building: Boolean(page.building), error: page.error || null, loading: false })

    if (page.building) {
      pollStatus()
    }
  } catch (error) {
    emit({ loading: false, error: errorText(error) })
  }
}

async function loadChats() {
  try {
    chats = await call('/chats')
    chatsErrorShown = false
    toFrames({ type: 'chats', data: chats })
  } catch (error) {
    if (!chatsErrorShown) {
      chatsErrorShown = true
      host.notify({ kind: 'error', message: `Mapa firmy: konverzace se nenačetly (${errorText(error)})` })
    }
  }
}

async function askRefresh(force) {
  try {
    const status = await call('/refresh', { method: 'POST', body: { force } })

    emit({ building: Boolean(status.building), error: status.error || null })

    if (status.building) {
      pollStatus()
    }
  } catch (error) {
    emit({ error: errorText(error) })
  }
}

function pollStatus() {
  clearTimeout(statusTimer)
  statusTimer = setTimeout(async () => {
    try {
      const status = await call('/status')

      if (status.building) {
        emit({ building: true })
        pollStatus()

        return
      }

      const newData = status.data_at !== store.dataAt

      emit({ building: false, error: status.error || null })

      if (newData) {
        await loadPage()
      }
    } catch (error) {
      emit({ building: false, error: errorText(error) })
    }
  }, STATUS_POLL_MS)
}

/** Runs while at least one copy of the map is on screen. */
function start() {
  window.addEventListener('message', onMessage)
  void loadPage().then(() => askRefresh(false))
  void loadChats()
  chatsTimer = setInterval(loadChats, CHATS_EVERY_MS)
  refreshTimer = setInterval(() => askRefresh(false), REFRESH_CHECK_MS)

  const active = activeAtom()

  stopWatchingActive = active && typeof active.listen === 'function' ? active.listen(sendActive) : null
}

function stop() {
  window.removeEventListener('message', onMessage)
  clearInterval(chatsTimer)
  clearInterval(refreshTimer)
  clearTimeout(statusTimer)
  clearTimeout(replyTimer)

  if (stopWatchingActive) {
    stopWatchingActive()
    stopWatchingActive = null
  }
}

/** A reply just finished somewhere: a conversation moved, or a new one exists. */
function onReplyFinished() {
  if (mounts > 0) {
    clearTimeout(replyTimer)
    replyTimer = setTimeout(loadChats, CHATS_AFTER_REPLY_MS)
  }
}

// ── the frames ───────────────────────────────────────────────────────────────

/** The page with our token and the user's place written in, so it knows it is framed, whom to trust and where to open. */
function framedDoc(html) {
  const boot = JSON.stringify({ token, view: place.view, layer: place.layer, panel: place.panel }).replace(/</g, '\\u003c')

  return html.replace(BOOT_MARK, `<script>window.__MAPA_HOST__=${boot}</script>`)
}

function toFrame(element, message) {
  if (element.contentWindow) {
    // '*' because a sandboxed frame has no origin of its own; the token is the check.
    element.contentWindow.postMessage({ source: 'mapa-host', token, ...message }, '*')
  }
}

function toFrames(message) {
  for (const [element, state] of frames) {
    if (state.ready) {
      toFrame(element, message)
    }
  }
}

function cleanPanel(panel) {
  if (!panel || !PANEL_KINDS.includes(panel.kind)) {
    return null
  }

  const text = value => (typeof value === 'string' && value.length <= PANEL_TEXT_MAX ? value : null)

  return { kind: panel.kind, path: text(panel.path), id: text(panel.id), chats: Boolean(panel.chats) }
}

/** Zoom, position, layer and open side panel, as the frame reports them. */
function rememberPlace(message) {
  const view = message.view

  if (view && typeof view.k === 'number' && Number.isFinite(view.k)) {
    place = {
      view: { k: view.k, x: Number(view.x) || 0, y: Number(view.y) || 0 },
      layer: typeof message.layer === 'string' ? message.layer : null,
      panel: cleanPanel(message.panel)
    }
  }
}

// ── the conversation open in the app ─────────────────────────────────────────

function activeAtom() {
  return host.state && host.state.focusedStoredSessionId ? host.state.focusedStoredSessionId : null
}

function activeMessage() {
  const atom = activeAtom()
  const id = atom && typeof atom.get === 'function' ? atom.get() : null

  return { type: 'active', id: typeof id === 'string' ? id : null }
}

function sendActive() {
  toFrames(activeMessage())
}

// ── the map beside the chat ──────────────────────────────────────────────────

/** Is the full page (the map filling the main area) on screen? */
function pageShown() {
  const hash = String((window.location && window.location.hash) || '')
  const path = hash.replace(/^#/, '').split('?')[0]

  return path === ROUTE || path === `${ROUTE}/`
}

/** Put a copy of the map into a tile beside the main area. True when it is there afterwards. */
function openBeside() {
  if (closeBeside) {
    return true
  }

  if (typeof host.openWorkspace !== 'function') {
    return false // an older app: no tiles for plugins
  }

  try {
    closeBeside = host.openWorkspace(BESIDE_ID, {
      title: 'Mapa firmy',
      minWidth: BESIDE_MIN_WIDTH,
      dock: { pane: 'workspace', pos: BESIDE_SIDE },
      render: () => jsx(MapPage, { tile: true }),
      onClose: () => {
        closeBeside = null
      }
    })

    return true
  } catch (error) {
    closeBeside = null
    console.warn(`[${ID}] the map could not be placed beside the chat:`, error)

    return false
  }
}

/**
 * A chat is about to take the main area. When the map fills it and no other copy is on screen, put a
 * copy beside the chat first, so the user keeps the map while talking. Without tiles the chat simply
 * replaces the map, as the app does for every page.
 */
function keepMapBeside() {
  if (pageShown() && frames.size <= 1) {
    openBeside()
  }
}

/** The explicit way: the map to the side, a chat in the main area. */
function showBeside() {
  if (!pageShown() && frames.size > 0 && !closeBeside) {
    return // a copy is on screen and it is neither the full page nor our tile: the app's own split already shows it beside the chat
  }

  if (!openBeside()) {
    host.notify({
      kind: 'info',
      message: 'Tahle verze aplikace neumí dát mapu vedle chatu. Zkus pravým tlačítkem na „Mapa firmy“ → Open in split.'
    })

    return
  }

  if (pageShown()) {
    host.navigate(CHAT_ROUTE)
  }
}

// ── what the frame asks for ──────────────────────────────────────────────────

async function openChat(id, inTab) {
  try {
    if (!inTab) {
      keepMapBeside()
    }

    await host.openSession(id, { intent: inTab ? 'tab' : 'in-place' })
  } catch (error) {
    host.notify({ kind: 'error', message: `Konverzaci se nepodařilo otevřít (${errorText(error)})` })
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** A fresh chat with the context of the thing already in the message box; the user adds the question. */
async function newChat(text) {
  try {
    keepMapBeside()
    await host.newChat()

    let written = false

    if (host.composer && typeof host.composer.setDraft === 'function') {
      for (let attempt = 0; attempt < DRAFT_TRIES && !written; attempt++) {
        written = await host.composer.setDraft('new', text)

        if (!written) {
          await sleep(DRAFT_RETRY_MS)
        }
      }
    }

    if (written) {
      host.composer.focus('new')

      return
    }

    const copied = await os.writeClipboard(text)

    host.notify({
      kind: 'info',
      message: copied
        ? 'Kontext z mapy je ve schránce. Vlož ho do zprávy, aby se konverzace na mapě zařadila.'
        : 'Kontext z mapy se nepodařilo vložit do zprávy.'
    })
  } catch (error) {
    host.notify({ kind: 'error', message: `Novou konverzaci se nepodařilo založit (${errorText(error)})` })
  }
}

function openLink(url) {
  if (url.startsWith(ODOO_PREFIX)) {
    void os.openExternal(url)
  }
}

function frameOf(source) {
  for (const element of frames.keys()) {
    if (element.contentWindow === source) {
      return element
    }
  }

  return null
}

function onMessage(event) {
  const message = event.data

  if (!message || message.source !== 'mapa-firmy' || message.token !== token) {
    return
  }

  const element = frameOf(event.source)

  if (!element) {
    return
  }

  const state = frames.get(element)

  if (message.type === 'ready') {
    state.ready = true
    state.errorShown = false

    if (chats) {
      toFrame(element, { type: 'chats', data: chats })
    }

    toFrame(element, activeMessage())
  } else if (message.type === 'view') {
    rememberPlace(message)
  } else if (message.type === 'open' && typeof message.id === 'string') {
    rememberPlace(message)
    void openChat(message.id, Boolean(message.tab))
  } else if (message.type === 'new' && typeof message.text === 'string') {
    rememberPlace(message)
    void newChat(message.text)
  } else if (message.type === 'link' && typeof message.url === 'string') {
    openLink(message.url)
  } else if (message.type === 'error' && typeof message.message === 'string' && !state.errorShown) {
    // Nobody sees the frame's console, so its first error is shown here.
    state.errorShown = true
    host.notify({ kind: 'error', message: `Mapa firmy: chyba na stránce (${message.message.slice(0, 200)})` })
  }
}

/** Ref callback of one copy's <iframe>: keeps the shared list of frames in step with what is mounted. */
function useFrame() {
  const held = useRef(null)
  const attach = useRef(element => {
    if (held.current && held.current !== element) {
      frames.delete(held.current)
    }

    held.current = element

    if (element) {
      frames.set(element, { ready: false, errorShown: false })
    }
  })

  return attach.current
}

// ── the page ─────────────────────────────────────────────────────────────────

const timeFormat = new Intl.DateTimeFormat('cs-CZ', {
  timeZone: TIME_ZONE,
  day: 'numeric',
  month: 'numeric',
  hour: 'numeric',
  minute: '2-digit'
})

/** One copy of the map: the full page, or (tile: true) our tile beside the chat. */
function MapPage(props) {
  const tile = Boolean(props && props.tile)

  useSyncExternalStore(subscribe, getVersion)

  const attachFrame = useFrame()

  useEffect(() => {
    if (mounts++ === 0) {
      start()
    }

    if (!tile && closeBeside && pageShown()) {
      closeBeside() // the full page is back: one map is enough
    }

    return () => {
      if (--mounts === 0) {
        stop()
      }
    }
  }, [])

  // Rebuilt only for new data or a new copy, so the frame does not reload on every status change.
  const doc = useMemo(() => (store.html ? framedDoc(store.html) : null), [store.html])

  const bar = jsxs('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      flex: '0 0 auto',
      padding: '4px 10px',
      fontSize: '12px',
      color: 'var(--ui-text-secondary)',
      borderBottom: '1px solid var(--ui-stroke-secondary)'
    },
    children: [
      jsx('span', { style: { fontWeight: 600, color: 'var(--ui-text-primary)' }, children: 'Mapa firmy' }),
      jsx('span', {
        children: store.dataAt ? `data z ${timeFormat.format(new Date(store.dataAt))}` : 'data zatím nejsou'
      }),
      store.building ? jsx('span', { children: 'obnovuji data…' }) : null,
      store.error && !store.building
        ? jsx('span', { className: 'text-ds-warning', title: store.error, children: 'poslední obnova selhala' })
        : null,
      jsx('span', { style: { flex: '1 1 auto' } }),
      tile
        ? jsx(Button, {
            size: 'xs',
            variant: 'ghost',
            title: 'Mapa přes celou plochu',
            onClick: () => host.navigate(ROUTE),
            children: 'Na celou plochu'
          })
        : jsx(Button, {
            size: 'xs',
            variant: 'ghost',
            title: 'Mapa vlevo, chat vpravo',
            onClick: showBeside,
            children: 'Vedle chatu'
          }),
      jsx(Button, {
        size: 'xs',
        variant: 'ghost',
        disabled: store.building,
        onClick: () => void askRefresh(true),
        children: 'Obnovit data'
      })
    ]
  })

  const body = doc
    ? jsx('iframe', {
        ref: attachFrame,
        title: 'Mapa firmy',
        sandbox: 'allow-scripts',
        srcDoc: doc,
        style: { flex: '1 1 auto', minHeight: 0, width: '100%', border: 0, display: 'block' }
      })
    : jsx('div', {
        style: { padding: '24px', fontSize: '13px', color: 'var(--ui-text-secondary)' },
        children: store.loading ? 'Načítám mapu…' : store.error || 'Mapa není k dispozici.'
      })

  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
    children: [bar, body]
  })
}

export default {
  id: ID, // must match the folder name
  name: 'Mapa firmy',
  register(ctx) {
    rest = ctx.rest
    os = ctx.os

    ctx.registerMany([
      {
        id: 'page',
        area: ROUTES_AREA,
        data: { path: ROUTE },
        render: () => jsx(MapPage, {})
      },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        order: 40,
        data: { codicon: 'compass', label: 'Mapa firmy', path: ROUTE }
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'company-map.open',
          label: 'Mapa firmy',
          keywords: ['mapa', 'firma', 'kokpit', 'map', 'cockpit'],
          run: () => host.navigate(ROUTE)
        }
      },
      {
        id: 'beside',
        area: PALETTE_AREA,
        data: {
          id: 'company-map.beside',
          label: 'Mapa firmy vedle chatu',
          keywords: ['mapa', 'firma', 'vedle', 'chat', 'split', 'map'],
          run: showBeside
        }
      }
    ])

    if (typeof ctx.onEvent === 'function') {
      ctx.onEvent('message.complete', onReplyFinished)
    }

    ctx.onDispose(() => {
      if (closeBeside) {
        closeBeside()
      }

      stop()
    })
  }
}
