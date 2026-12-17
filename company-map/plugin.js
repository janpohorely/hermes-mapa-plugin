/**
 * company-map: "Mapa firmy" as a page of the Hermes app (left menu → Mapa firmy).
 *
 * What it does
 *   - Shows the cockpit of the whole company (built on the Hermes server from live data) in a
 *     sandboxed frame.
 *   - Holds the conversation with Hermes inside the map. A click on a conversation, or on "Nová
 *     konverzace", turns the map's own side block into that conversation. The user reads it there,
 *     writes, stops a reply, answers Hermes's questions and approvals, and stretches the block to the
 *     size that suits. The map stays where it was: nothing navigates, no window and no tile opens.
 *   - Keeps it fresh: while a map is on screen it asks the server to rebuild the data when they are
 *     older than the server's limit; the frame reloads on new data and keeps its zoom, position and
 *     side block (what it shows, the size and place the user gave it, what is typed and not sent).
 *   - Hands the frame the list of conversations (read live from the server every minute and after each
 *     finished reply) and tells it which conversation is open, so the map shows them at each area and
 *     thing and marks the open one.
 *   - Acts for the frame, which cannot leave its sandbox: opens an Odoo link in the browser and shows
 *     the frame's first script error as a toast.
 *
 * Who draws what
 *   The frame cannot reach the gateway and this plugin cannot draw inside the frame, so the work is
 *   split. The mirror below holds the conversation (gateway calls and events) and tells every frame
 *   its state in a `chat` message; the frame draws it in its side block and sends back what the user
 *   does: chat-send, chat-stop, chat-approve, chat-answer, chat-close, chat-app, chat-draft. Each of
 *   them carries the key of the conversation it was made in, so one that arrives late is dropped.
 *   The settled transcript travels only when it changed; the state of the running turn travels with
 *   every change. Titles and messages are kept in memory only, never written anywhere.
 *
 * How the block mirrors the app's own chat
 *   The block is a second view of the same live conversation, not a copy of it. The mirror talks to
 *   the gateway through host.request, the door the app's chat uses:
 *     session.resume {session_id: stored id}  wakes the conversation, or attaches to it when the
 *                                             app's chat already has it live, and returns the
 *                                             transcript plus the turn in flight
 *     prompt.submit {session_id: runtime id}  sends a message into that one live conversation
 *     session.create                          a new conversation; the first message carries the
 *                                             context of the thing on the map
 *     session.interrupt · approval.respond · clarify.lock
 *   and hears the reply through ctx.onEvent (message.start/delta/interim/complete, tool.start/complete,
 *   error, approval.request, clarify.request) for the id the gateway gave the live conversation.
 *   The gateway speaks one of two dialects and the app's client hides most of the difference; what is
 *   left is handled here:
 *     - the shared gateway (what the desktop app gets from a Hermes server): the live conversation
 *       goes by its stored id; a full read returns stored rows in `messages` and, when asked with
 *       display_projection, the rows to draw in `display_messages`; a turn in flight is an entry of
 *       `pending` with status "started"; `revision` moves with every turn.
 *     - the terminal gateway: the live conversation has its own runtime id, which changes when it is
 *       released and woken again; `messages` are the rows to draw; the turn in flight is `inflight`.
 *     map → chat: a message sent here is a turn of the stored conversation; the app's chat shows it.
 *     chat → map: a turn started anywhere else begins with a message.start the mirror did not ask
 *                 for; it then re-reads the conversation to show what was asked and follows the reply.
 *   A light check (every 5 s while Hermes works, every 15 s otherwise) catches what events cannot
 *   carry or what was missed: Hermes's questions and approvals, the end of a turn, a turn from
 *   another surface. After every turn the stored transcript replaces what was put together from the
 *   stream. The mirror never closes the live conversation: the app's chat may be using it.
 *
 * Several copies of the map can be on screen at once (the app's own split); every copy has its own
 * frame and all of them share the data, the timers, the remembered place and the open conversation.
 *
 * Links: the frame may ask to open an address only when it starts with one of LINK_PREFIXES (Odoo and
 * the Shopify admin); any other link in a reply is shown as text.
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
 * react/jsx-runtime may be imported. The SDK is imported as a whole so that a piece an older app does
 * not have yet is simply undefined here instead of stopping the plugin from loading.
 */

import * as sdk from '@hermes/plugin-sdk'
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const { Button, host, PALETTE_AREA, ROUTES_AREA, SIDEBAR_NAV_AREA } = sdk

const ID = 'company-map'
const ROUTE = '/mapa-firmy'
const BOOT_MARK = '<!--__HOST_BOOT__-->' // placeholder in the page where the frame's token is written
const LINK_PREFIXES = ['https://odoo.cockyna.cz/', 'https://admin.shopify.com/'] // the only addresses the frame may ask to open
const CHATS_EVERY_MS = 60_000
const CHATS_AFTER_REPLY_MS = 6_000 // just past the server's own cache of the list
const REFRESH_CHECK_MS = 600_000 // ask whether the data got older than the server's limit
const STATUS_POLL_MS = 4_000 // while a rebuild runs
const PANEL_KINDS = ['sub', 'item', 'problems', 'chats'] // side panels the frame may ask to have reopened
const PANEL_TEXT_MAX = 120
const LINK_KEYS = ['item', 'node', 'area'] // #/mapa-firmy?item=task:91 · ?node=marketing/obaly · ?area=marketing, as in Hermes's replies
const LINK_TEXT_MAX = 160
const BLOCK_PX_MAX = 10_000 // a remembered size of the side block beyond this is not a size
const TIME_ZONE = 'Europe/Prague'

// The conversation inside the map.
const CHAT_COLS = 96 // the width the gateway formats for; the app's own chat asks for the same
const RESUME_TIMEOUT_MS = 180_000 // waking a conversation on a cold backend takes a while
const WATCH_RUNNING_MS = 5_000 // while Hermes works: its questions, and an end we did not hear
const WATCH_IDLE_MS = 15_000 // otherwise: a turn started elsewhere whose start we did not hear
const DELTA_FLUSH_MS = 80 // streamed text is drawn in batches, not letter by letter
const ROWS_SENT_MAX = 400 // settled rows handed to the frame; what is older stays in the app's chat
const DRAFT_MAX = 20_000 // characters of an unsent message kept for a frame that loads again
const LIVE_TOOLS_MAX = 200
const NOTE_MAX = 240
const GONE_CODE = 4001 // the terminal gateway no longer holds the live conversation under that runtime id
const GONE_TEXT = /session not found|not in memory|unknown session|reopen the session/i
const MIRROR_EVENTS = [
  'message.start',
  'message.delta',
  'message.interim',
  'message.complete',
  'tool.start',
  'tool.complete',
  'error',
  'approval.request', // the shared gateway announces Hermes's approvals and questions; the terminal one does not
  'clarify.request'
]
const CONTEXT_HEAD = /^Mapa firmy › [^\n]*\[mapa:[^\]\n]+\]/ // first line of a conversation started from the map
const USER_KINDS = ['', 'user', 'steer', 'skill_invocation'] // display kinds drawn as the user's own bubble

function errorText(error) {
  return error instanceof Error ? error.message : error && typeof error.message === 'string' ? error.message : String(error)
}

// ── the conversation inside the map: reading what the gateway sends ───────────

/** A conversation started from the map opens with a block describing the thing; split it from what the user wrote. */
function splitContext(text) {
  if (!CONTEXT_HEAD.test(text)) {
    return { text, context: null }
  }

  const cut = text.indexOf('\n\n')

  return cut < 0 ? { text: '', context: text } : { text: text.slice(cut + 2).trim(), context: text.slice(0, cut) }
}

/** "Logistika › MP-Sped" out of a context block. */
function contextLabel(context) {
  return context
    .split('\n')[0]
    .replace(/\s*\[mapa:[^\]]*\]\s*$/, '')
    .replace(/^Mapa firmy › /, '')
}

const userRow = text => ({ kind: 'user', ...splitContext(text) })
const rowText = row => (row.context ? `${row.context}\n\n${row.text}`.trim() : row.text)
const clip = text => (text.length > NOTE_MAX ? `${text.slice(0, NOTE_MAX)}…` : text)

function toolsRow(tools) {
  return tools.length ? [{ kind: 'tools', count: tools.length, names: [...new Set(tools.map(tool => tool.name))] }] : []
}

/** The text of a stored row whose content is a list of parts (text, images). */
function partsText(content) {
  if (!Array.isArray(content)) {
    return typeof content === 'string' ? content : ''
  }

  return content
    .map(part => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : part && part.type ? `[${part.type}]` : ''))
    .filter(Boolean)
    .join('\n')
}

/**
 * The gateway's rows as the map draws them: the user's and Hermes's bubbles, with every run of tool
 * calls folded into one line. Rows without text (a step that only called tools) are dropped.
 * Meant for display rows ({role, text, name}); stored rows ({role, content, tool_name}) are read too,
 * for a gateway that did not send the display ones.
 */
export function toRows(messages) {
  const rows = []

  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== 'object') {
      continue
    }

    if (message.role === 'tool') {
      const given = message.name || message.tool_name
      const name = typeof given === 'string' && given ? given : 'nástroj'
      const last = rows[rows.length - 1]

      if (last && last.kind === 'tools') {
        last.count++

        if (!last.names.includes(name)) {
          last.names.push(name)
        }
      } else {
        rows.push({ kind: 'tools', count: 1, names: [name] })
      }

      continue
    }

    const text = (typeof message.text === 'string' ? message.text : partsText(message.content)).trim()
    const kind = typeof message.display_kind === 'string' ? message.display_kind : ''

    if (!text) {
      continue
    }

    if (message.role === 'user' && USER_KINDS.includes(kind)) {
      rows.push(userRow(text))
    } else if (message.role === 'assistant' && !kind) {
      rows.push({ kind: 'assistant', text })
    } else {
      rows.push({ kind: 'note', text: clip(text) }) // a system notice, a summary of older turns, an automatic continuation
    }
  }

  return rows
}

/** The message in flight, unless the stored transcript already ends with it. */
function stillPending(rows, candidate) {
  const text = typeof candidate === 'string' ? candidate.trim() : ''

  if (!text) {
    return null
  }

  for (let index = rows.length - 1; index >= 0; index--) {
    if (rows[index].kind === 'assistant') {
      break
    }

    if (rows[index].kind === 'user') {
      return rowText(rows[index]) === text ? null : text
    }
  }

  return text
}

/** What Hermes waits for, out of a snapshot: an approval, questions, or something only the app's chat can answer. */
function readRequests(snapshot) {
  const open = Array.isArray(snapshot.open_requests) ? snapshot.open_requests.filter(entry => entry && typeof entry === 'object') : []
  const clarify = open.find(entry => entry.method === 'clarify' && entry.params && Array.isArray(entry.params.questions))
  const other = open.find(entry => entry.method !== 'clarify' && entry.method !== 'approval')
  const approval = snapshot.pending_approval && typeof snapshot.pending_approval === 'object' ? snapshot.pending_approval : null
  const text = value => (typeof value === 'string' ? value : '')

  return {
    approval: approval
      ? {
          requestId: text(approval.request_id) || null,
          command: text(approval.command),
          description: text(approval.description),
          choices: Array.isArray(approval.choices) && approval.choices.length ? approval.choices.map(String) : ['once', 'deny']
        }
      : null,
    questions: clarify
      ? {
          requestId: String(clarify.id),
          items: clarify.params.questions
            .filter(question => question && question.qid)
            .map(question => ({
              qid: String(question.qid),
              question: text(question.question),
              choices: Array.isArray(question.choices) ? question.choices.map(String) : [],
              multi: Boolean(question.multi_select)
            }))
        }
      : null,
    otherRequest: other ? String(other.method) : null
  }
}

/** What the user asked in the turn that is running: `inflight` on the terminal gateway, a started entry of `pending` on the shared one. */
function flightUser(snapshot) {
  const flight = snapshot.inflight && typeof snapshot.inflight === 'object' ? snapshot.inflight : null

  if (flight && typeof flight.user === 'string' && flight.user.trim()) {
    return flight.user.trim()
  }

  const started = (Array.isArray(snapshot.pending) ? snapshot.pending : []).find(
    entry =>
      entry &&
      entry.status === 'started' &&
      !entry.automation && // a background result woke Hermes: nobody typed that
      entry.display_kind !== 'hidden' &&
      typeof entry.text === 'string' &&
      entry.text.trim()
  )

  return started ? started.text.trim() : ''
}

/** A value that changes when the conversation gets a turn: the shared gateway's revision, else the message count. */
function moveMark(snapshot) {
  const mark = typeof snapshot.revision === 'number' ? snapshot.revision : snapshot.message_count

  return typeof mark === 'number' && Number.isFinite(mark) ? mark : null
}

/** The rows of a full snapshot to draw. */
const drawn = snapshot => (Array.isArray(snapshot.display_messages) ? snapshot.display_messages : snapshot.messages)

const sameRequests = (a, b) => JSON.stringify([a.approval, a.questions, a.otherRequest]) === JSON.stringify([b.approval, b.questions, b.otherRequest])

function isGone(error) {
  return Boolean(error) && (error.code === GONE_CODE || GONE_TEXT.test(errorText(error)))
}

// ── the conversation inside the map: the mirror ───────────────────────────────

/**
 * One conversation held in the map. `request(method, params, timeoutMs)` is the gateway's JSON-RPC
 * door, `onChange()` is called after every change of the state returned by getState(). Gateway events
 * are fed in through onEvent(event). No UI in here, so the test can play the gateway against it.
 */
export function createMirror({ request, onChange }) {
  const blank = () => ({
    open: false,
    key: 0, // changes whenever another conversation takes the block
    storedId: null, // the durable id; null until a new conversation is created by its first message
    runtimeId: null, // the id of the live conversation in the gateway; changes when it is released and woken again
    title: '',
    context: null, // a new conversation: the thing on the map it is about, sent with the first message
    rows: [], // the settled transcript
    pendingUser: null, // a message in flight that the settled transcript does not end with yet
    live: null, // { text, tools } of the reply being written
    running: false,
    loading: false,
    sending: false,
    loadError: null,
    error: null,
    approval: null,
    questions: null,
    otherRequest: null
  })

  let s = blank()
  let generation = 0 // answers that belong to a conversation the map has left are dropped by this
  let expectStart = false // our own message is on its way: its message.start needs no re-read
  let baseline = null // the conversation's move mark at the last light check
  let answering = false // answers are being handed over: a snapshot taken meanwhile still lists the questions
  let paused = false // no map on screen
  let watchTimer = null
  let flushTimer = null
  let buffered = '' // streamed text not drawn yet
  let chain = Promise.resolve() // reads of one conversation run one after another
  let syncQueued = false

  const set = patch => {
    s = { ...s, ...patch }
    onChange()
  }

  const liveNow = () => s.live || { text: '', tools: [] }

  /** The settled rows plus what the running turn has produced so far, in the order it happened. */
  const sealed = extra => [...s.rows, ...(s.pendingUser ? [userRow(s.pendingUser)] : []), ...toolsRow(liveNow().tools), ...extra]

  function reset(next) {
    generation++
    clearTimeout(watchTimer)
    clearTimeout(flushTimer)
    flushTimer = null
    buffered = ''
    expectStart = false
    answering = false
    baseline = null
    syncQueued = false
    chain = Promise.resolve() // a read still on its way for the conversation just left must not hold up the next one
    s = { ...blank(), ...next, key: generation }
    onChange()
  }

  function queue(task) {
    chain = chain.then(task).catch(error => console.warn(`[${ID}] conversation in the map:`, error))
  }

  function arm() {
    clearTimeout(watchTimer)

    if (s.open && s.storedId && !paused) {
      watchTimer = setTimeout(() => queue(check), s.running ? WATCH_RUNNING_MS : WATCH_IDLE_MS)
    }
  }

  function requestSync() {
    if (!syncQueued) {
      const mine = generation

      syncQueued = true
      queue(() => {
        if (mine !== generation) {
          return null // asked for a conversation the map has left
        }

        syncQueued = false

        return sync()
      })
    }
  }

  /** One snapshot of the conversation; null when the map has moved on meanwhile. */
  async function read(full) {
    const mine = generation
    // The parameters the app's own chat sends; a full read also asks for the rows to draw.
    const params = { session_id: s.storedId, cols: CHAT_COLS, omit_messages: !full, ...(full ? { display_projection: true } : {}) }
    const snapshot = await request('session.resume', params, RESUME_TIMEOUT_MS)

    if (mine !== generation) {
      return null
    }

    if (!snapshot || typeof snapshot !== 'object' || !snapshot.session_id) {
      throw new Error('server neposlal konverzaci')
    }

    return snapshot
  }

  /** Take a snapshot over: `rows` when it carried the transcript, null for a light one. */
  function apply(snapshot, rows) {
    const running = Boolean(snapshot.running)
    const flight = snapshot.inflight && typeof snapshot.inflight === 'object' ? snapshot.inflight : null
    const patch = { runtimeId: String(snapshot.session_id), running, loading: false }
    const requests = readRequests(snapshot)

    if (!answering && !sameRequests(requests, s)) {
      Object.assign(patch, requests)
    }

    if (rows) {
      patch.rows = rows
      patch.loadError = null
    }

    if (running) {
      const written = flight && typeof flight.assistant === 'string' ? flight.assistant : ''
      const live = liveNow()

      patch.pendingUser = stillPending(rows || s.rows, flightUser(snapshot) || s.pendingUser)
      patch.live = live

      if (written.length > live.text.length + buffered.length) {
        // text written while nobody here was listening (the map attached in the middle of a reply)
        buffered = ''
        patch.live = { text: written, tools: live.tools }
      }
    } else if (!s.sending) {
      patch.pendingUser = null
      patch.live = null
    }

    set(patch)
  }

  /** The full read: the stored transcript is the truth. */
  async function sync() {
    const mine = generation

    if (!s.open || !s.storedId) {
      return
    }

    try {
      const snapshot = await read(true)

      if (snapshot) {
        apply(snapshot, toRows(drawn(snapshot)))
      }
    } catch (error) {
      if (mine === generation) {
        set({ loading: false, loadError: `Konverzaci se nepodařilo načíst (${errorText(error)})` })
      }
    }

    if (mine === generation) {
      arm()
    }
  }

  /** The light check: is a turn running, did the conversation move, does Hermes wait for something. */
  async function check() {
    const mine = generation

    if (!s.open || !s.storedId || paused) {
      return
    }

    let snapshot = null

    try {
      snapshot = await read(false)
    } catch (error) {
      console.warn(`[${ID}] the check of the conversation failed, the next one asks again:`, error)
    }

    if (mine !== generation) {
      return
    }

    if (!snapshot) {
      arm()

      return
    }

    const mark = moveMark(snapshot)
    const moved = baseline !== null && mark !== null && mark !== baseline
    const running = Boolean(snapshot.running)

    baseline = mark

    if (running !== s.running || String(snapshot.session_id) !== s.runtimeId || (moved && !running)) {
      await sync() // a turn began or ended without us hearing it, or the live conversation was replaced

      return
    }

    apply(snapshot, null)
    arm()
  }

  function flush() {
    clearTimeout(flushTimer)
    flushTimer = null

    if (buffered) {
      const live = liveNow()
      const text = live.text + buffered

      buffered = ''
      set({ running: true, live: { text, tools: live.tools } })
    }
  }

  /** A gateway event. Everything that is not about the conversation held in the map is ignored. */
  function onEvent(event) {
    if (!s.open || !s.runtimeId || !event || event.session_id !== s.runtimeId) {
      return
    }

    const payload = event.payload && typeof event.payload === 'object' ? event.payload : {}
    const type = event.type

    if (type === 'message.start') {
      const ours = expectStart

      expectStart = false
      flush()
      set({ running: true, live: { text: '', tools: [] } })

      if (!ours) {
        requestSync() // written somewhere else (the app's chat): read what was asked
      }

      arm()
    } else if (type === 'message.delta') {
      if (typeof payload.text === 'string' && payload.text) {
        buffered += payload.text

        if (!flushTimer) {
          flushTimer = setTimeout(flush, DELTA_FLUSH_MS)
        }
      }
    } else if (type === 'message.interim') {
      // Hermes's remark between two steps: its own bubble, the reply goes on below it.
      flush()

      const text = typeof payload.text === 'string' ? payload.text.trim() : ''

      set({ rows: sealed(text ? [{ kind: 'assistant', text }] : []), pendingUser: null, live: { text: '', tools: [] } })
    } else if (type === 'tool.start') {
      const live = liveNow()

      if (live.tools.length < LIVE_TOOLS_MAX) {
        const tool = {
          id: String(payload.tool_id || ''),
          name: typeof payload.name === 'string' && payload.name ? payload.name : 'nástroj',
          context: typeof payload.context === 'string' ? payload.context : '',
          done: false
        }

        set({ running: true, live: { text: live.text, tools: [...live.tools, tool] } })
      }
    } else if (type === 'tool.complete') {
      if (s.live) {
        const id = String(payload.tool_id || '')

        set({ live: { text: s.live.text, tools: s.live.tools.map(tool => (tool.id === id ? { ...tool, done: true } : tool)) } })
      }
    } else if (type === 'message.complete') {
      flush()

      const final = typeof payload.text === 'string' && payload.text.trim() ? payload.text.trim() : liveNow().text.trim()

      set({ rows: sealed(final ? [{ kind: 'assistant', text: final }] : []), pendingUser: null, live: null, running: false, sending: false })
      requestSync() // replace what was put together from the stream by the stored transcript
    } else if (type === 'approval.request' || type === 'clarify.request') {
      queue(check) // read it from the gateway, in the one shape the snapshot gives
    } else if (type === 'error') {
      flush()
      set({
        error: typeof payload.message === 'string' && payload.message ? payload.message : 'Hermes ohlásil chybu.',
        running: false,
        live: null,
        sending: false
      })
      requestSync()
    }
  }

  async function submit(text) {
    try {
      await request('prompt.submit', { session_id: s.runtimeId, text })
    } catch (error) {
      if (!isGone(error)) {
        throw error
      }

      // The gateway released the live conversation meanwhile: wake it again and send once more.
      const snapshot = await read(true)

      if (!snapshot) {
        throw error
      }

      set({ runtimeId: String(snapshot.session_id) })
      await request('prompt.submit', { session_id: s.runtimeId, text })
    }
  }

  /** Send the user's message. True when the gateway took it. */
  async function send(text) {
    const body = String(text || '').trim()

    if (!s.open || !body || s.sending || s.running) {
      return false
    }

    const mine = generation
    const message = !s.storedId && s.context ? `${s.context}\n\n${body}` : body

    set({ sending: true, error: null, pendingUser: message })

    try {
      if (!s.storedId) {
        const created = await request('session.create', { cols: CHAT_COLS, source: 'desktop' })

        if (mine !== generation) {
          return false
        }

        if (!created || !created.session_id || !created.stored_session_id) {
          throw new Error('nová konverzace nevznikla')
        }

        set({ storedId: String(created.stored_session_id), runtimeId: String(created.session_id) })
      } else if (!s.runtimeId) {
        const snapshot = await read(true)

        if (!snapshot) {
          return false
        }

        apply(snapshot, toRows(drawn(snapshot)))
      }

      expectStart = true
      await submit(message)

      if (mine !== generation) {
        return false
      }

      set({ sending: false, running: true, live: liveNow() })
      arm()

      return true
    } catch (error) {
      expectStart = false

      if (mine === generation) {
        set({ sending: false, pendingUser: null, error: `Zprávu se nepodařilo odeslat (${errorText(error)})` })
      }

      return false
    }
  }

  async function stop() {
    if (s.runtimeId && s.running) {
      try {
        await request('session.interrupt', { session_id: s.runtimeId })
      } catch (error) {
        set({ error: `Odpověď se nepodařilo zastavit (${errorText(error)})` })
      }

      queue(check)
    }
  }

  async function approve(choice) {
    const approval = s.approval

    if (!approval || !s.runtimeId) {
      return
    }

    const mine = generation

    answering = true
    set({ approval: null })

    try {
      await request('approval.respond', {
        session_id: s.runtimeId,
        choice,
        ...(approval.requestId ? { request_id: approval.requestId } : {})
      })
    } catch (error) {
      if (mine === generation) {
        set({ error: `Rozhodnutí se nepodařilo předat (${errorText(error)})` })
      }
    }

    if (mine === generation) {
      answering = false
      queue(check) // still waiting? the check shows it again
    }
  }

  /** Answers to Hermes's questions: { qid: text }, a missing or empty one means skipped. */
  async function answer(answers) {
    const questions = s.questions

    if (!questions) {
      return
    }

    const mine = generation

    answering = true
    set({ questions: null })

    try {
      // One at a time and in order: the last answer closes the request.
      for (const item of questions.items) {
        const value = answers ? answers[item.qid] : null

        await request('clarify.lock', {
          request_id: questions.requestId,
          question_id: item.qid,
          answer: typeof value === 'string' && value ? value : null
        })
      }
    } catch (error) {
      if (mine === generation) {
        set({ error: `Odpověď se nepodařilo předat (${errorText(error)})` })
      }
    }

    if (mine === generation) {
      answering = false
      queue(check)
    }
  }

  return {
    getState: () => s,
    onEvent,
    send,
    stop,
    approve,
    answer,
    /** Show a stored conversation. */
    open(storedId, title) {
      reset({ open: true, storedId, title: title || '', loading: true })
      requestSync()
    },
    /** A conversation that does not exist yet; it is created by its first message. */
    startNew(context) {
      reset({ open: true, context: String(context || '').trim() || null, title: 'Nová konverzace' })
    },
    /** Leave the conversation. It stays live in the gateway: the app's chat may be using it. */
    close() {
      reset({})
    },
    retitle(title) {
      if (s.open && title && title !== s.title) {
        set({ title })
      }
    },
    /** No map is on screen: stop checking. Events still keep the state in step. */
    pause() {
      paused = true
      clearTimeout(watchTimer)
    },
    resume() {
      paused = false

      if (s.open && s.storedId) {
        requestSync()
      }
    }
  }
}

// ── state shared by every copy of the map ────────────────────────────────────

let rest = null // ctx.rest, set in register()
let os = null // ctx.os
const token = Math.random().toString(36).slice(2) + Date.now().toString(36) // proves a message comes from our frame
const store = { html: null, dataAt: null, building: false, error: null, loading: true }
const listeners = new Set()
let version = 0
const frames = new Map() // mounted <iframe> → { ready, errorShown, rows: the settled transcript it was last sent }
let mounts = 0 // copies of the map on screen
let chats = null // last conversations payload
let chatsErrorShown = false // one toast per outage is enough
let place = { view: null, layer: null, panel: null, block: null } // where the user is on the map; written into every new frame
let draft = { key: 0, text: '' } // typed into the held conversation and not sent; in memory only, for a frame that loads again
let statusTimer = null
let chatsTimer = null
let refreshTimer = null
let replyTimer = null
let stopWatchingActive = null
let lastActive // the open conversation as the frames were last told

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

const mirror = createMirror({
  request: (method, params, timeoutMs) => host.request(method, params, timeoutMs),
  onChange: () => {
    sendActive()
    sendChat()
  }
})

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

/** The title of a conversation as the server lists it; '' when it is not in the list (yet). */
function titleOf(id) {
  const known = chats && Array.isArray(chats.fresh) ? chats.fresh.find(chat => chat && chat.id === id) : null

  return known && typeof known.title === 'string' ? known.title : ''
}

async function loadChats() {
  try {
    chats = await call('/chats')
    chatsErrorShown = false
    toFrames({ type: 'chats', data: chats })
    mirror.retitle(titleOf(mirror.getState().storedId))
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
  window.addEventListener('hashchange', onLinkClicked)
  void loadPage().then(() => askRefresh(false))
  void loadChats()
  chatsTimer = setInterval(loadChats, CHATS_EVERY_MS)
  refreshTimer = setInterval(() => askRefresh(false), REFRESH_CHECK_MS)

  const active = activeAtom()

  stopWatchingActive = active && typeof active.listen === 'function' ? active.listen(sendActive) : null
  mirror.resume()
}

function stop() {
  window.removeEventListener('message', onMessage)
  window.removeEventListener('hashchange', onLinkClicked)
  clearInterval(chatsTimer)
  clearInterval(refreshTimer)
  clearTimeout(statusTimer)
  clearTimeout(replyTimer)
  mirror.pause()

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

/** What a link into the map asks to show: the first of item, node, area in the app's address (#/mapa-firmy?…), or null. */
function linkTarget() {
  const [path, search = ''] = String(window.location.hash || '').replace(/^#/, '').split('?')

  if (path !== ROUTE) {
    return null
  }

  const params = new URLSearchParams(search)

  for (const key of LINK_KEYS) {
    const value = params.get(key)

    if (value && value.length <= LINK_TEXT_MAX) {
      return { [key]: value }
    }
  }

  return null
}

/** A link was clicked while the map is open: the open copies fly there. A copy still loading got it in its boot. */
function onLinkClicked() {
  const target = linkTarget()

  if (target) {
    toFrames({ type: 'focus', focus: target })
  }
}

/**
 * A map link in Hermes's chat ([Obaly a kreativa](#/mapa-firmy?node=…)). The chat's markdown gives every link
 * target="_blank", and the app refuses new windows, so a plain click on it does nothing. Take the click before
 * the anchor does and move the app there; the same link clicked again (the address does not change) still flies.
 */
function onChatLinkClick(event) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return
  }

  const anchor = event.target && typeof event.target.closest === 'function' ? event.target.closest('a[href]') : null
  const href = anchor ? anchor.getAttribute('href') || '' : ''

  if (href !== `#${ROUTE}` && !href.startsWith(`#${ROUTE}?`)) {
    return
  }

  event.preventDefault()

  if (window.location.hash === href) {
    onLinkClicked()
  } else if (typeof host.navigate === 'function') {
    host.navigate(href.slice(1)) // also fronts the page when the map stands behind a tile; the open copies hear the hash change
  } else {
    window.location.hash = href
  }
}

/** The page with our token and the user's place written in, so it knows it is framed, whom to trust and where to open. */
function framedDoc(html, focus = null) {
  const boot = JSON.stringify({ token, view: place.view, layer: place.layer, panel: place.panel, block: place.block, focus }).replace(/</g, '\\u003c')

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

/** The side block as the frame reports it: whether it shows the conversation, which side it stands on, and the size and place the user gave it. */
function cleanBlock(block) {
  if (!block || typeof block !== 'object') {
    return null
  }

  const px = value => typeof value === 'number' && value > 0 && value <= BLOCK_PX_MAX
  const size = value => (value && px(value.w) && px(value.h) ? { w: Math.round(value.w), h: Math.round(value.h) } : null)
  const sizes = block.sizes && typeof block.sizes === 'object' ? block.sizes : {}

  const coordinate = value => typeof value === 'number' && Math.abs(value) <= BLOCK_PX_MAX
  const at = block.at && coordinate(block.at.x) && coordinate(block.at.y) ? { x: Math.round(block.at.x), y: Math.round(block.at.y) } : null

  return { chat: Boolean(block.chat), side: block.side === 'left' ? 'left' : 'right', at, sizes: { panel: size(sizes.panel), chat: size(sizes.chat) } }
}

/** Zoom, position, layer, open side panel and the block's size, as the frame reports them. */
function rememberPlace(message) {
  const view = message.view

  if (view && typeof view.k === 'number' && Number.isFinite(view.k)) {
    place = {
      view: { k: view.k, x: Number(view.x) || 0, y: Number(view.y) || 0 },
      layer: typeof message.layer === 'string' ? message.layer : null,
      panel: cleanPanel(message.panel),
      block: cleanBlock(message.block)
    }
  }
}

// ── the open conversation, as the map marks it ───────────────────────────────

function activeAtom() {
  return host.state && host.state.focusedStoredSessionId ? host.state.focusedStoredSessionId : null
}

/** The conversation held in the map's own block, else the one open in the app's chat. */
function activeMessage() {
  const held = mirror.getState()
  const atom = activeAtom()
  const focused = atom && typeof atom.get === 'function' ? atom.get() : null
  const id = held.open ? held.storedId : focused

  return { type: 'active', id: typeof id === 'string' ? id : null }
}

function sendActive() {
  const message = activeMessage()

  if (message.id !== lastActive) {
    lastActive = message.id
    toFrames(message)
  }
}

// ── what the frame asks for ──────────────────────────────────────────────────

/** The app's own chat: on ⌘-click (a tab), from the block's "V chatu" button, or when this app cannot talk to the gateway. */
async function openInApp(id, options) {
  try {
    await host.openSession(id, options)
  } catch (error) {
    host.notify({ kind: 'error', message: `Konverzaci se nepodařilo otevřít (${errorText(error)})` })
  }
}

const canMirror = () => typeof host.request === 'function'

function openChat(id, inTab) {
  const held = mirror.getState()

  if (inTab) {
    void openInApp(id, { intent: 'tab' })
  } else if (!canMirror()) {
    host.notify({ kind: 'info', message: 'Tahle verze aplikace neumí konverzaci přímo v mapě, otevírám ji v běžném chatu.' })
    void openInApp(id, { intent: 'in-place' })
  } else if (held.open && held.storedId === id && !held.loadError) {
    sendChat() // already held: the frames are told again, nothing is read twice
  } else {
    mirror.open(id, titleOf(id))
  }
}

function newChat(text) {
  if (canMirror()) {
    mirror.startNew(text)
  } else {
    host.notify({ kind: 'info', message: 'Tahle verze aplikace neumí konverzaci přímo v mapě. Založ ji v běžném chatu.' })
  }
}

function openLink(url) {
  if (LINK_PREFIXES.some(prefix => url.startsWith(prefix))) {
    void os.openExternal(url)
  }
}

// ── the conversation, as the frames draw it ──────────────────────────────────

function stepsText(count) {
  return `${count} ${count === 1 ? 'krok' : count < 5 ? 'kroky' : 'kroků'}`
}

/** What Hermes is doing right now, in one line. */
function liveToolsLine(tools) {
  const current = [...tools].reverse().find(tool => !tool.done) || tools[tools.length - 1]
  const detail = current.context ? ` · ${current.context}` : ''

  return `⚙ ${current.name}${detail}${tools.length > 1 ? ` (${stepsText(tools.length)})` : ''}`
}

/** Everything about the held conversation except its settled transcript. */
function chatState() {
  const held = mirror.getState()

  if (!held.open) {
    return { open: false }
  }

  return {
    open: true,
    key: held.key,
    id: held.storedId,
    isNew: !held.storedId,
    title: held.title,
    about: held.context ? contextLabel(held.context) : null, // a new conversation: the thing on the map it is about
    loading: held.loading,
    running: held.running,
    sending: held.sending,
    loadError: held.loadError,
    error: held.error,
    approval: held.approval,
    questions: held.questions,
    otherRequest: held.otherRequest,
    pending: held.pendingUser ? userRow(held.pendingUser) : null,
    live: held.live ? { text: held.live.text, note: held.live.tools.length ? liveToolsLine(held.live.tools) : '' } : null,
    cut: Math.max(0, held.rows.length - ROWS_SENT_MAX),
    draft: draft.key === held.key ? draft.text : ''
  }
}

/** Tell one frame the conversation. The settled transcript goes along only when this frame has not got it yet. */
function chatTo(element, state) {
  const held = mirror.getState()
  const rows = held.open ? held.rows : null
  const message = { type: 'chat', state: chatState() }

  if (rows && state.rows !== rows) {
    message.rows = rows.slice(-ROWS_SENT_MAX)
  }

  state.rows = rows
  toFrame(element, message)
}

function sendChat() {
  for (const [element, state] of frames) {
    if (state.ready) {
      chatTo(element, state)
    }
  }
}

/** What the user did in the conversation drawn in a frame. One made in a conversation the map no longer holds is dropped. */
function onChatMessage(element, message) {
  const held = mirror.getState()

  if (!held.open || message.key !== held.key) {
    return
  }

  if (message.type === 'chat-send' && typeof message.text === 'string') {
    const { key, text } = message

    draft = { key, text: '' }
    void mirror.send(text).then(sent => {
      if (!sent) {
        toFrame(element, { type: 'chat-sent', ok: false, key, text }) // not taken: the text goes back into the box
      }
    })
  } else if (message.type === 'chat-draft' && typeof message.text === 'string') {
    draft = { key: held.key, text: message.text.slice(0, DRAFT_MAX) }
  } else if (message.type === 'chat-stop') {
    void mirror.stop()
  } else if (message.type === 'chat-approve' && held.approval && held.approval.choices.includes(message.choice)) {
    void mirror.approve(message.choice)
  } else if (message.type === 'chat-answer' && held.questions && message.answers && typeof message.answers === 'object') {
    const answers = {}

    for (const item of held.questions.items) {
      const value = message.answers[item.qid]

      if (typeof value === 'string' && value) {
        answers[item.qid] = value
      }
    }

    void mirror.answer(answers)
  } else if (message.type === 'chat-close') {
    mirror.close()
  } else if (message.type === 'chat-app' && held.storedId) {
    void openInApp(held.storedId, { intent: 'in-place', awaitHydration: true, forceResume: true })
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
    state.rows = null // a frame that loaded again has no transcript
    chatTo(element, state)
  } else if (message.type === 'view') {
    rememberPlace(message)
  } else if (message.type === 'open' && typeof message.id === 'string') {
    rememberPlace(message)
    openChat(message.id, Boolean(message.tab))
  } else if (message.type === 'new' && typeof message.text === 'string') {
    rememberPlace(message)
    newChat(message.text)
  } else if (message.type === 'link' && typeof message.url === 'string') {
    openLink(message.url)
  } else if (message.type === 'error' && typeof message.message === 'string' && !state.errorShown) {
    // Nobody sees the frame's console, so its first error is shown here.
    state.errorShown = true
    host.notify({ kind: 'error', message: `Mapa firmy: chyba na stránce (${message.message.slice(0, 200)})` })
  } else if (typeof message.type === 'string' && message.type.startsWith('chat-')) {
    onChatMessage(element, message)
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
      frames.set(element, { ready: false, errorShown: false, rows: null })
    }
  })

  return attach.current
}

// ── the page ─────────────────────────────────────────────────────────────────

const MUTED = 'var(--ui-text-secondary)'
const STRONG = 'var(--ui-text-primary)'
const LINE = '1px solid var(--ui-stroke-secondary)'

const timeFormat = new Intl.DateTimeFormat('cs-CZ', {
  timeZone: TIME_ZONE,
  day: 'numeric',
  month: 'numeric',
  hour: 'numeric',
  minute: '2-digit'
})

/** One copy of the map. The conversation is drawn by the map itself, in its side block. */
function MapPage() {
  useSyncExternalStore(subscribe, getVersion)

  const attachFrame = useFrame()

  useEffect(() => {
    if (mounts++ === 0) {
      start()
    }

    return () => {
      if (--mounts === 0) {
        stop()
      }
    }
  }, [])

  // A copy opened by a link shows that thing once; a frame rebuilt later for new data keeps the user's own place.
  const link = useRef(undefined)

  if (link.current === undefined) {
    link.current = linkTarget()
  }

  // Rebuilt only for new data or a new copy, so the frame does not reload on every status change.
  const doc = useMemo(() => (store.html ? framedDoc(store.html, link.current) : null), [store.html])

  useEffect(() => {
    if (doc) {
      link.current = null
    }
  }, [doc])

  const bar = jsxs('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      flex: '0 0 auto',
      padding: '4px 10px',
      fontSize: '12px',
      color: MUTED,
      borderBottom: LINE
    },
    children: [
      jsx('span', { style: { fontWeight: 600, color: STRONG }, children: 'Mapa firmy' }),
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

  const map = doc
    ? jsx('iframe', {
        ref: attachFrame,
        title: 'Mapa firmy',
        sandbox: 'allow-scripts',
        srcDoc: doc,
        style: { flex: '1 1 auto', minWidth: 0, minHeight: 0, width: '100%', border: 0, display: 'block' }
      })
    : jsx('div', {
        style: { flex: '1 1 auto', padding: '24px', fontSize: '13px', color: MUTED },
        children: store.loading ? 'Načítám mapu…' : store.error || 'Mapa není k dispozici.'
      })

  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
    children: [bar, map]
  })
}

export default {
  id: ID, // must match the folder name
  name: 'Mapa firmy',
  register(ctx) {
    rest = ctx.rest
    os = ctx.os

    if (typeof document !== 'undefined') {
      document.addEventListener('click', onChatLinkClick, true) // before the chat's own link handling
      ctx.onDispose(() => document.removeEventListener('click', onChatLinkClick, true))
    }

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

    // Without events the mirror still follows the conversation through its checks, only a few seconds late.
    if (typeof ctx.onEvent === 'function') {
      for (const type of MIRROR_EVENTS) {
        ctx.onEvent(type, event => {
          mirror.onEvent(event)

          if (type === 'message.complete') {
            onReplyFinished()
          }
        })
      }
    }

    ctx.onDispose(() => {
      mirror.close()
      stop()
    })
  }
}
