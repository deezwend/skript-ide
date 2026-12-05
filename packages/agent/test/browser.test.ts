import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pruneBrowserSnapshots } from '../src/context'
import type { Message } from '../src/messages'
import type { BrowserController } from '../src/tool'
import {
  BROWSER_TOOL_NAMES,
  browserClickTool,
  browserFindTool,
  browserOpenTool,
  browserScreenshotTool,
  browserScrollTool,
  browserSelectTool,
  browserShowTool,
  browserTools,
  browserTypeTool,
  browserWaitTool
} from '../src/tools/browser'
import { makeContext } from './helpers'

function fakeBrowser(calls: string[]): BrowserController {
  return {
    navigate: async (url) => (calls.push(`open ${url}`), `snapshot of ${url}`),
    snapshot: async () => 'snapshot',
    describe: async (ref) => `button "Send" [${ref}]`,
    click: async (ref) => (calls.push(`click ${ref}`), 'after click'),
    type: async (ref, text, options) => (calls.push(`type ${ref} ${text} ${options.clear} ${options.submit}`), 'after type'),
    select: async (ref, value) => (calls.push(`select ${ref} ${value}`), `selected ${value}`),
    press: async (key) => `pressed ${key}`,
    scroll: async (direction, _signal, ref) => (calls.push(`scroll ${direction} ${ref ?? 'page'}`), `scrolled ${direction}`),
    wait: async (options) => (calls.push(`wait ${options.text ?? ''}/${options.gone ?? ''}/${options.timeoutMs ?? ''}`), 'after wait'),
    find: async (query) => (calls.push(`find ${query}`), `found ${query}`),
    screenshot: async (options) => (
      calls.push(`screenshot ${options.annotate !== false}`),
      { content: 'Tab: 1 of 1\nURL: https://example.com/\nTitle: Example', images: [{ type: 'image', mediaType: 'image/jpeg', data: 'AQID' }] }
    ),
    back: async () => 'back',
    listTabs: () => '* [1] Example',
    newTab: async () => 'new tab',
    selectTab: async (id) => `tab ${id}`,
    closeTab: async (id) => `closed ${id}`,
    upload: async (ref, files) => (calls.push(`upload ${ref} ${files.length}`), 'after upload'),
    show: () => calls.push('show'),
    currentUrl: () => 'https://example.com/'
  }
}

test('browser tools list matches the exported tools and require approval only for page actions', () => {
  assert.deepEqual(browserTools.map((tool) => tool.name).sort(), [...BROWSER_TOOL_NAMES].sort())
  const exec = browserTools.filter((tool) => tool.permission === 'exec').map((tool) => tool.name).sort()
  assert.deepEqual(exec, ['browser_click', 'browser_close_tab', 'browser_press', 'browser_select', 'browser_type', 'browser_upload'])
})

test('browser_open and browser_click drive the controller', async () => {
  const calls: string[] = []
  const context = { ...makeContext(), browser: fakeBrowser(calls) }
  assert.equal(await browserOpenTool.execute({ url: ' https://example.com ' }, context), 'snapshot of https://example.com')
  assert.equal(await browserClickTool.execute({ ref: 3 }, context), 'after click')
  const preview = await browserClickTool.preview!({ ref: 3 }, context)
  assert.match(preview.summary, /button "Send" \[3\].*example\.com/)
  assert.deepEqual(calls, ['open https://example.com', 'click 3'])
})

test('browser_type defaults to replacing the value and shows the text in the approval', async () => {
  const calls: string[] = []
  const context = { ...makeContext(), browser: fakeBrowser(calls) }
  await browserTypeTool.execute({ ref: 2, text: 'hi', submit: true }, context)
  assert.deepEqual(calls, ['type 2 hi true true'])
  assert.match((await browserTypeTool.preview!({ ref: 2, text: 'hi', submit: true }, context)).summary, /"hi".*press Enter/)
})

test('browser_select, browser_scroll, browser_find, browser_wait, and browser_screenshot drive the controller', async () => {
  const calls: string[] = []
  const context = { ...makeContext(), browser: fakeBrowser(calls) }
  assert.equal(await browserSelectTool.execute({ ref: 4, value: 'Paper' }, context), 'selected Paper')
  assert.equal(await browserScrollTool.execute({ direction: 'down', ref: 7 }, context), 'scrolled down')
  assert.equal(await browserFindTool.execute({ query: 'Skript' }, context), 'found Skript')
  assert.equal(await browserWaitTool.execute({ text: 'Done', timeoutMs: 3000 }, context), 'after wait')
  const shot = await browserScreenshotTool.execute({}, context)
  assert.ok(typeof shot !== 'string' && shot.images?.length === 1)
  assert.deepEqual(calls, ['select 4 Paper', 'scroll down 7', 'find Skript', 'wait Done//3000', 'screenshot true'])
})

test('pruneBrowserSnapshots keeps only recent snapshots and images', () => {
  const snap = (n: number) => `Tab: 1 of 1\nURL: https://example.com/${n}\nTitle: Page ${n}\n\nPage text:\nbody ${n}`
  const img = { type: 'image' as const, mediaType: 'image/jpeg' as const, data: 'AQID' }
  const messages: Message[] = [
    { role: 'user', content: [{ type: 'tool_result', callId: '1', content: snap(1), images: [img] }] },
    { role: 'user', content: [{ type: 'tool_result', callId: '2', content: snap(2), images: [img] }] },
    { role: 'user', content: [{ type: 'tool_result', callId: '3', content: snap(3) }] },
    { role: 'user', content: [{ type: 'tool_result', callId: '4', content: snap(4) }] }
  ]
  const pruned = pruneBrowserSnapshots(messages, 2, 1)
  assert.ok(pruned)
  const r0 = pruned.messages[0].content[0]
  const r1 = pruned.messages[1].content[0]
  const r2 = pruned.messages[2].content[0]
  const r3 = pruned.messages[3].content[0]
  assert.ok(r0.type === 'tool_result' && r0.content.includes('omitted') && !r0.images)
  assert.ok(r1.type === 'tool_result' && r1.content.includes('omitted') && r1.images?.length === 1)
  assert.ok(r2.type === 'tool_result' && r2.content.includes('body 3'))
  assert.ok(r3.type === 'tool_result' && r3.content.includes('body 4'))
})

test('browser tools validate input and need a browser', async () => {
  const context = { ...makeContext(), browser: fakeBrowser([]) }
  await assert.rejects(browserClickTool.execute({ ref: 0 }, context), /positive integer/)
  await assert.rejects(browserOpenTool.execute({ url: '' }, context), /url is required/)
  await assert.rejects(browserFindTool.execute({ query: '   ' }, context), /query is required/)
  await assert.rejects(browserSelectTool.execute({ ref: 1, value: '' }, context), /value is required/)
  await assert.rejects(browserOpenTool.execute({ url: 'https://a.b' }, makeContext()), /not available/)
  assert.match(await browserShowTool.execute({}, context), /panel is open/)
})
