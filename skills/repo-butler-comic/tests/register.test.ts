import { describe, expect, test, tier } from 'claude-code/testing'

tier('user')

const TOOL = 'mcp__repo-butler-comic__strip'

const panel = (scene: string, text: string) => ({
  scene,
  cast: [{ who: 'reginald', mood: 'calm' }],
  say: [{ who: 'reginald', text }],
})

const SCRIPT = {
  title: 'The Daily Butler Briefing',
  date: '7 October 2026',
  panels: [panel('morning-room', 'Good morning, sir.'), panel('fireside', 'All Gold.'), panel('study', 'Will that be all?')],
  stats: '14 repos * 14 Gold',
}

describe('register', () => {
  test('session start registers the strip tool with its script schema', async ($, on) => {
    const registered: { name: string; inputSchema?: Record<string, unknown> }[] = []
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('tool.register', ($, e) => {
      registered.push(e)
      return { value: { tool: `mcp__repo-butler-comic__${e.name}` } }
    })

    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })

    expect(registered.map(t => t.name)).toEqual(['strip'])
    expect(registered[0]?.inputSchema).toMatchObject({ required: ['title', 'date', 'panels', 'stats'] })
  })

  test('a script that fits is accepted and kept for the drawing', async $ => {
    const answer = await $.tool.call({ tool: TOOL, ...SCRIPT })

    expect(answer.deny).toBeUndefined()
    expect(typeof answer.result).toBe('string')
    expect(JSON.parse(answer.result as string)).toMatchObject({ drawn: true, script: { title: SCRIPT.title } })
  })

  test('words that overflow a panel are refused naming the panel', async $ => {
    const long = 'Sir, '.repeat(80)
    const answer = await $.tool.call({ tool: TOOL, ...SCRIPT, panels: [panel('kitchen', long), SCRIPT.panels[1], SCRIPT.panels[2]] })

    expect(answer.deny).toContain('panel 1')
  })

  test('the accepted strip draws three rasters side by side on a wide terminal', async $ => {
    const ui = await $.ui.mount({
      plugin: 'repo-butler-comic',
      surface: 'terminal',
      component: 'ToolResult',
      props: { tool_use_id: 't1', tool: TOOL, output: JSON.stringify({ drawn: true, script: SCRIPT }), isErrored: false },
      viewport: { columns: 160, rows: 50 },
    })

    expect(await ui.findAll({ type: 'Raster' })).toHaveLength(3)
    expect(await ui.find({ type: 'Text', text: /THE DAILY BUTLER BRIEFING/ })).toBeDefined()
    await ui.unmount()
  })

  test('a narrow terminal stacks the panels and the frame text', async $ => {
    const ui = await $.ui.mount({
      plugin: 'repo-butler-comic',
      surface: 'terminal',
      component: 'ToolResult',
      props: { tool_use_id: 't3', tool: TOOL, output: JSON.stringify({ drawn: true, script: SCRIPT }), isErrored: false },
      viewport: { columns: 80, rows: 50 },
    })

    expect(await ui.findAll({ type: 'Raster' })).toHaveLength(3)
    const rows = (await ui.findAll({ type: 'Box' })).filter(b => (b as { props?: { width?: number } }).props?.width === 42)
    expect(rows.length).toBe(2)
    for (const box of rows) expect((box as { props?: { flexDirection?: string } }).props?.flexDirection).toBe('column')
    await ui.unmount()
  })

  test('a terminal that shows images draws the strip as three pictures', async ($, on) => {
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('tool.register', ($, e) => ({ value: { tool: `mcp__repo-butler-comic__${e.name}` } }))
    on('env.get', ($, e) => ({ value: e.name === 'TERM_PROGRAM' ? 'ghostty' : undefined }))
    const read: string[] = []
    on('fs.read', ($, e, next) => {
      read.push(e.path)
      return next(e)
    })
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })

    const ui = await $.ui.mount({
      plugin: 'repo-butler-comic',
      surface: 'terminal',
      component: 'ToolResult',
      props: { tool_use_id: 't5', tool: TOOL, output: JSON.stringify({ drawn: true, script: SCRIPT }), isErrored: false },
      viewport: { columns: 160, rows: 50 },
    })

    const images = await ui.findAll({ type: 'Image' })
    expect(images).toHaveLength(3)
    expect(await ui.findAll({ type: 'Raster' })).toHaveLength(0)
    expect((images[1] as { props?: { alt?: string } }).props?.alt).toContain('All Gold.')
    // the household is painted from the mod's own picture files
    const names = read.map(path => path.replace(/^.*\/assets\//, 'assets/')).sort()
    expect(names.filter(name => !name.startsWith('assets/cat/'))).toEqual(['assets/bg/fireside.png', 'assets/bg/morning-room.png', 'assets/bg/study.png', 'assets/cast/reginald-stand.png'])
    // and the cat, who wanders into one panel of every strip that does not cast him
    expect(names.filter(name => /^assets\/cat\/[a-z]+\.png$/.test(name))).toHaveLength(1)
    await ui.unmount()
  })

  test('REPO_BUTLER_COMIC=pixel keeps the block art on such a terminal', async ($, on) => {
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('tool.register', ($, e) => ({ value: { tool: `mcp__repo-butler-comic__${e.name}` } }))
    on('env.get', ($, e) => ({ value: e.name === 'TERM_PROGRAM' ? 'ghostty' : e.name === 'REPO_BUTLER_COMIC' ? 'pixel' : undefined }))
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })

    const ui = await $.ui.mount({
      plugin: 'repo-butler-comic',
      surface: 'terminal',
      component: 'ToolResult',
      props: { tool_use_id: 't6', tool: TOOL, output: JSON.stringify({ drawn: true, script: SCRIPT }), isErrored: false },
      viewport: { columns: 160, rows: 50 },
    })

    expect(await ui.findAll({ type: 'Raster' })).toHaveLength(3)
    await ui.unmount()
  })

  test('the acting survives the round trip to the drawing', async $ => {
    const acted = {
      ...SCRIPT,
      time: 'evening',
      footnote: "Reginald's note: the almanac is a week old.",
      panels: [
        { ...SCRIPT.panels[0], sfx: '*sip*', cast: [{ who: 'reginald', mood: 'smug', pose: 'teacup', fx: 'sparkle' }] },
        { ...SCRIPT.panels[1], shot: 'dramatic', say: [{ who: 'reginald', text: 'All Gold!', style: 'shout' }] },
        SCRIPT.panels[2],
      ],
    }
    const answer = await $.tool.call({ tool: TOOL, ...acted })

    expect(answer.deny).toBeUndefined()
    expect(JSON.parse(answer.result as string).script).toMatchObject({
      time: 'evening',
      footnote: acted.footnote,
      panels: [{ sfx: '*sip*', cast: [{ pose: 'teacup', fx: 'sparkle' }] }, { shot: 'dramatic' }, {}],
    })
  })

  test('an unknown pose is refused by name', async $ => {
    const answer = await $.tool.call({ tool: TOOL, ...SCRIPT, panels: [{ ...SCRIPT.panels[0], cast: [{ who: 'reginald', pose: 'pirouette' }] }, SCRIPT.panels[1], SCRIPT.panels[2]] })

    expect(answer.deny).toContain('pirouette')
  })

  test('the footnote is drawn under the strip', async $ => {
    const ui = await $.ui.mount({
      plugin: 'repo-butler-comic',
      surface: 'terminal',
      component: 'ToolResult',
      props: { tool_use_id: 't4', tool: TOOL, output: JSON.stringify({ drawn: true, script: { ...SCRIPT, footnote: 'The almanac is a week old.' } }), isErrored: false },
      viewport: { columns: 160, rows: 50 },
    })

    expect(await ui.find({ type: 'Text', text: /almanac is a week old/ })).toBeDefined()
    await ui.unmount()
  })

  test('another tool result is left to the engine', async ($, on) => {
    on('ui.render', ($, e) => {
      const { Text } = $.ui.resolve(e)
      return h(Text, {}, 'the engine row')
    })
    const ui = await $.ui.mount({
      plugin: 'repo-butler-comic',
      surface: 'terminal',
      component: 'ToolResult',
      props: { tool_use_id: 't2', tool: 'mcp__other__strip', output: JSON.stringify({ script: SCRIPT }), isErrored: false },
      viewport: { columns: 160, rows: 50 },
    })

    expect(await ui.findAll({ type: 'Raster' })).toHaveLength(0)
    expect(await ui.find({ text: /the engine row/ })).toBeDefined()
    await ui.unmount()
  })
})
