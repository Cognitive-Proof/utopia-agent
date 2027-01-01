const $ = (id) => document.getElementById(id)
const SECTION = { new: 'new', invited: 'invited', asking: 'asking', allowed: 'allowed', declined: 'over', ended: 'over' }
let me
let shown

function item(text, at) {
  const li = document.createElement('li')
  li.textContent = text
  if (at) {
    const time = document.createElement('time')
    time.dateTime = at
    time.textContent = new Date(at).toLocaleString()
    li.append(time)
  }
  return li
}

function show() {
  // Nothing moves while nothing changed
  const now = JSON.stringify(me)
  if (now === shown) return
  shown = now
  document.title = $('name').textContent = me.name
  for (const id of new Set(Object.values(SECTION))) $(id).hidden = SECTION[me.state] !== id
  if (me.qr) $('qr').src = me.qr
  $('link').value = me.invitation ?? ''
  if (me.state !== 'allowed') return
  $('did').textContent = me.did
  $('sites').replaceChildren(...(me.sites.length ? me.sites.map((site) => item(site)) : [item('None yet: your wallet asks you first.')]))
  $('activity').replaceChildren(...me.activity.map(({ text, at }) => item(text, at)))
}

async function refresh() {
  try {
    const response = await fetch('/api/me')
    if (!response.ok) throw new Error()
    me = await response.json()
    $('status').textContent = ''
    show()
  } catch {
    $('status').textContent = 'The agent can’t be reached at the moment. This page tries again by itself.'
  }
}

async function connect({ target }) {
  target.disabled = true
  try {
    const response = await fetch('/api/connect', { method: 'POST' })
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? 'That didn’t work. Try again.')
    await refresh()
  } catch (error) {
    $('status').textContent = error.message
  } finally {
    target.disabled = false
  }
}
$('connect').addEventListener('click', connect)
$('again').addEventListener('click', connect)
$('copy').addEventListener('click', async ({ target }) => {
  $('link').select()
  // Without permission it is at least selected
  if (!(await navigator.clipboard.writeText(me.invitation).then(() => true, () => false))) return
  target.textContent = 'Copied'
  setTimeout(() => (target.textContent = 'Copy the link'), 2000)
})

await refresh()
setInterval(() => document.hidden || refresh(), 2000)
document.addEventListener('visibilitychange', () => document.hidden || refresh())
