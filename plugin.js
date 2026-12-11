/**
 * company-map: "Mapa firmy" as a page of the Hermes app (left menu → Mapa firmy).
 *
 * What it does
 *   - Shows the cockpit of the whole company (built on the Hermes server from live data) in a
 *     sandboxed frame that fills the page.
 *   - Keeps it fresh: on opening the page, and every ten minutes while it is open, it asks the server
 *     to rebuild the data when they are older than the server's limit; the frame reloads on new data
 *     and keeps its zoom and position.
 *   - Hands the frame the list of conversations (read live from the server, every two minutes), so the
 *     map shows them at each area and thing.
 *   - Acts for the frame, which cannot leave its sandbox: opens a conversation, starts a new one with
 *     the context of a thing already written into the message box, opens an Odoo link in the browser,
 *     and shows the frame's first script error as a toast.
 *
 * Data: the plugin's own backend on the Hermes server (~/.hermes/plugins/company-map)
 *   GET /page · GET /chats · GET /status · POST /refresh {force}
 * The page itself comes from /home/hermes/mapa-firmy/navrhy/kokpit.html on the server.
 *
 * Install on the machine that runs the desktop app:
 *   ~/.hermes/desktop-plugins/company-map/plugin.js
 * Master copy: /home/hermes/mapa-firmy/app/plugin.js on the Hermes server.
 *
 * Plain ESM, loaded uncompiled: UI is jsx() calls. Only @hermes/plugin-sdk, react and
 * react/jsx-runtime may be imported.
 */

import { Button, host, PALETTE_AREA, ROUTES_AREA, SIDEBAR_NAV_AREA } from '@hermes/plugin-sdk'
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'company-map'
const ROUTE = '/mapa-firmy'
const BOOT_MARK = '<!--__HOST_BOOT__-->' // placeholder in the page where the frame's token is written
const ODOO_PREFIX = 'https://odoo.cockyna.cz/' // the only links the frame may ask to open
const CHATS_EVERY_MS = 120_000
const REFRESH_CHECK_MS = 600_000 // ask whether the data got older than the server's limit
const STATUS_POLL_MS = 4_000 // while a rebuild runs
const DRAFT_RETRY_MS = 150 // the new chat's message box needs a moment to appear
const DRAFT_TRIES = 20
const TIME_ZONE = 'Europe/Prague'

// ── state shared by every mount of the page ──────────────────────────────────

let rest = null // ctx.rest, set in register()
let os = null // ctx.os
const token = Math.random().toString(36).slice(2) + Date.now().toString(36) // proves a message comes from our frame
const store = { html: null, dataAt: null, building: false, error: null, loading: true }
const listeners = new Set()
let version = 0
let frame = null // the mounted <iframe>
let frameReady = false // the page inside said it is listening
let chats = null // last conversations payload
let lastView = null // the frame's zoom and position, restored after a reload
let lastLayer = null
let statusTimer = null
let frameErrorShown = false // one toast per loaded page is enough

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
    sendChats()
  } catch (error) {
    host.notify({ kind: 'error', message: `Mapa firmy: konverzace se nenačetly (${errorText(error)})` })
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

// ── the frame ────────────────────────────────────────────────────────────────

/** The page with our token written in, so it knows it is framed and whom to trust. */
function framedDoc(html) {
  const boot = JSON.stringify({ token, view: lastView, layer: lastLayer }).replace(/</g, '\\u003c')

  return html.replace(BOOT_MARK, `<script>window.__MAPA_HOST__=${boot}</script>`)
}

function sendChats() {
  if (frameReady && chats && frame && frame.contentWindow) {
    // '*' because a sandboxed frame has no origin of its own; the token is the check.
    frame.contentWindow.postMessage({ source: 'mapa-host', token, type: 'chats', data: chats }, '*')
  }
}

async function openChat(id, inTab) {
  try {
    await host.openSession(id, { intent: inTab ? 'tab' : 'in-place' })
  } catch (error) {
    host.notify({ kind: 'error', message: `Konverzaci se nepodařilo otevřít (${errorText(error)})` })
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** A fresh chat with the context of the thing already in the message box; the user adds the question. */
async function newChat(text) {
  try {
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

function onMessage(event) {
  const message = event.data

  if (!frame || event.source !== frame.contentWindow || !message || message.source !== 'mapa-firmy' || message.token !== token) {
    return
  }

  if (message.type === 'ready') {
    frameReady = true
    sendChats()
  } else if (message.type === 'view' && message.view && typeof message.view.k === 'number') {
    lastView = { k: message.view.k, x: Number(message.view.x) || 0, y: Number(message.view.y) || 0 }
    lastLayer = typeof message.layer === 'string' ? message.layer : null
  } else if (message.type === 'open' && typeof message.id === 'string') {
    void openChat(message.id, Boolean(message.tab))
  } else if (message.type === 'new' && typeof message.text === 'string') {
    void newChat(message.text)
  } else if (message.type === 'link' && typeof message.url === 'string') {
    openLink(message.url)
  } else if (message.type === 'error' && typeof message.message === 'string' && !frameErrorShown) {
    // Nobody sees the frame's console, so its first error is shown here.
    frameErrorShown = true
    host.notify({ kind: 'error', message: `Mapa firmy: chyba na stránce (${message.message.slice(0, 200)})` })
  }
}

function setFrame(element) {
  if (element !== frame) {
    frame = element
    frameReady = false
    frameErrorShown = false
  }
}

// ── the page ─────────────────────────────────────────────────────────────────

const timeFormat = new Intl.DateTimeFormat('cs-CZ', {
  timeZone: TIME_ZONE,
  day: 'numeric',
  month: 'numeric',
  hour: 'numeric',
  minute: '2-digit'
})

function MapPage() {
  useSyncExternalStore(subscribe, getVersion)

  useEffect(() => {
    window.addEventListener('message', onMessage)
    void loadPage().then(() => askRefresh(false))
    void loadChats()

    const chatsTimer = setInterval(loadChats, CHATS_EVERY_MS)
    const refreshTimer = setInterval(() => askRefresh(false), REFRESH_CHECK_MS)

    return () => {
      window.removeEventListener('message', onMessage)
      clearInterval(chatsTimer)
      clearInterval(refreshTimer)
      clearTimeout(statusTimer)
      setFrame(null)
    }
  }, [])

  // Rebuilt only for new data or a new mount, so the frame does not reload on every status change.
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
        ref: setFrame,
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
      }
    ])

    ctx.onDispose(() => clearTimeout(statusTimer))
  }
}
