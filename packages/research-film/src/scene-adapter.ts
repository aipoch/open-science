import { z } from 'zod'
import type { ResearchVideoSessionSource } from './source.js'
import type { SceneVideoTour } from './scene-video.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { researchFilmResources } from './resources.js'

// Match the initialization point where the native viewer hands control to its animation loop.
// Keep the original geometry, panels and data in the case. Only control names reach the author.
const panelsReady = /^([ \t]*)window\.__lab\.ready = true;/mu
const roomReady =
  /(window\.__lab=\{[^{};]{1,500}\bobjs:\w+[^{};]{0,500}\}),requestAnimationFrame\(\w+\),setTimeout\(\(\)=>\{try\{\w+\.selfTests\.interaction=.{1,240}?\},\d+\)/u
const stationLoop = /\nwindow\.requestAnimationFrame\(loop\);/u

export function inspectSceneAdapter(
  html: string
):
  | { kind: 'panels' | 'room' | 'stations'; exhibits: string[]; interaction?: SceneInteraction }
  | undefined {
  let kind: 'panels' | 'room' | 'stations'
  let names: RegExp
  if (
    panelsReady.test(html) &&
    html.includes('renderer.render(scene, camera)') &&
    html.includes('const stations = []')
  ) {
    kind = 'panels'
    names = /\bPANELS\.(\w+)\s*=\s*\{/gu
  } else if (html.includes('interactables') && roomReady.test(html)) {
    kind = 'room'
    names = /\bobject_id:"([\w.-]+)"/gu
  } else if (
    /renderer\.render\(T3\.scene,\s*(?:T3\.camera|c)\)/u.test(html) &&
    /lab\.openPanel\s*=\s*openPanel/u.test(html) &&
    stationLoop.test(html)
  ) {
    kind = 'stations'
    names = /\{\s*id:\s*'([\w.-]+)',\s*n:\s*\d+,\s*title:/gu
  } else return undefined
  const exhibits = [...new Set(Array.from(html.matchAll(names), (match) => match[1]!))]
  if (!exhibits.length) return undefined
  const interaction = sceneInteraction(html, kind)
  return {
    kind,
    exhibits,
    ...(interaction && exhibits.includes(interaction.exhibit) && { interaction })
  }
}

type SceneInteraction = NonNullable<ResearchVideoSessionSource['scene']>['interaction']

// Advertise only controls present in this version of the exhibit.
function sceneInteraction(html: string, kind: 'panels' | 'room' | 'stations'): SceneInteraction {
  if (kind === 'panels' && html.includes('PANELS.compare =') && html.includes('Side by side'))
    return {
      exhibit: 'compare',
      title: 'Compare the structures',
      narration: 'Switch from superposition to a side-by-side view of the two structures.'
    }
  if (
    kind === 'room' &&
    html.includes('object_id:"data_terminal"') &&
    html.includes('alternative_ratio_tests.csv')
  )
    return {
      exhibit: 'data_terminal',
      title: 'Compare the ratios',
      narration: 'Open the alternative ratio tests alongside the original F2 results.'
    }
  if (kind === 'stations' && html.includes('id="mb-s"') && html.includes('id="mb-read"'))
    return {
      exhibit: 'modular',
      title: 'Change the slit position',
      narration: 'Change the slit position to see how the calculated tip coefficient varies.'
    }
  return undefined
}

export async function adaptNativeScene(html: string): Promise<string | undefined> {
  const adapter = inspectSceneAdapter(html)
  if (!adapter) return
  const bridge = await readFile(
    join(researchFilmResources().sceneDirectory, 'native-tour.js'),
    'utf8'
  )
  const launch = 'window.attachNativeFilmTour'
  let adapted: string
  if (adapter.kind === 'panels') {
    adapted = html
      .replace(/\n {2}loop\(\);\s*\n\}\)\(\);/u, '\n})();')
      .replace(
        panelsReady,
        (ready) =>
          ready +
          `update(0); ${launch}({scene,camera,renderer,stations,open:openPanel,close:()=>closePanel(true)});`
      )
  } else if (adapter.kind === 'room') {
    adapted = html.replace(roomReady, (_, lab: string) => lab + ',' + launch + '(window.__lab)')
  } else {
    adapted = html.replace(
      stationLoop,
      () =>
        `\ntick(0); ${launch}({scene:T3?.scene,camera:T3?.camera,renderer,stations:ST.map(station => {
        goTo(station.id,false);
        const end = state.fly;
        const stand = end && Number.isFinite(end.x1)
          ? T3.camera.position.clone().set(end.x1,1.75,end.z1)
          : typeof travel !== 'undefined' && travel?.to
            ? T3.camera.position.clone().fromArray(travel.to) : undefined;
        return {...station,stand};
      }),open:openPanel,close:closePanel});`
    )
  }
  const style =
    '<style>#start,#hud,#intro,#dock,#topbar,#help,#pad,#cross,#diag,#headline,#shading,#target-label{display:none!important}</style>'
  return adapted.replace(
    /<head(?:\s[^>]*)?>/iu,
    (head) => head + style + '<script>' + bridge + '</script>'
  )
}

export const SCENE_EXHIBIT_PROMPT = `Direct a narrated walkthrough of the selected Session's actual 3D exhibits. Return JSON with title (two to five words), opening and stops. The opening is one short spoken research question that the scene can answer. Each stop has exhibit (an exact name from source.scene.exhibits), title, and narration (one plain English sentence of at most 16 words). When source.scene.interaction is present, include its exhibit and describe its visible action in that stop. Include the requested stops in route order when present in source.scene.exhibits. Pick any additional exhibits needed to show the findings and their qualifications. Speak about what the viewer sees and why it matters. Read the accepted research findings, omit file paths, markdown, build reports, and development history. The player handles timing, camera moves, word highlighting and the series closing. Do not invent results.`

const exhibitPlan = z.object({
  title: z.string().trim().min(1).max(120),
  opening: z.string().trim().min(1),
  stops: z
    .array(
      z.object({
        exhibit: z.string(),
        title: z.string().trim().min(1),
        narration: z.string().trim().min(1)
      })
    )
    .min(1)
    .max(12)
})

export function buildExhibitTour(
  raw: unknown,
  available: readonly string[],
  interaction?: NonNullable<
    import('./source.js').ResearchVideoSessionSource['scene']
  >['interaction']
): SceneVideoTour {
  const plan = exhibitPlan.parse(raw)
  const pose = { eye: [5, 3, 6], aim: [0, 0, 0], fov: 48 }
  const openingPose = { ...pose, shift: 0.12 }
  const narration: SceneVideoTour['narration'] = [
    { at: 0.3, text: plan.opening, role: 'body' as const }
  ]
  const shots: SceneVideoTour['shots'] = [
    { at: 0, title: plan.title, treatment: 'open', start: openingPose, finish: pose }
  ]
  const hold = (text: string): number => Math.max(3.8, 1.6 + text.split(/\s+/u).length / 2.8)
  const soundCues: NonNullable<SceneVideoTour['soundCues']> = []
  let at = hold(plan.opening)
  if (interaction && !plan.stops.some((stop) => stop.exhibit === interaction.exhibit))
    plan.stops.push(interaction)
  for (const authored of plan.stops) {
    // The native control defines precisely which evidence is shown, including the compared pair.
    const stop = interaction?.exhibit === authored.exhibit ? interaction : authored
    if (!available.includes(stop.exhibit))
      throw new Error('Use an exact exhibit name from source.scene.exhibits.')
    shots.push({
      at,
      title: stop.title,
      treatment: 'middle',
      exhibit: stop.exhibit,
      ...(interaction && stop.exhibit === interaction.exhibit && { demonstrate: true }),
      start: pose,
      finish: { ...pose, fov: 42 }
    })
    soundCues.push(
      {
        id: `approach-${shots.length}`,
        sound: 'approach',
        from: at,
        to: at + 0.8,
        crest: at + 0.47,
        pan: [-0.12, 0],
        peakDb: -29
      },
      {
        id: `open-${shots.length}`,
        sound: 'pin',
        from: at + 0.8,
        to: at + 0.91,
        pan: [0, 0],
        peakDb: -31
      }
    )
    narration.push({ at: at + 0.8, text: stop.narration, role: 'body' })
    at += hold(stop.narration)
  }
  shots.push({ at, title: 'Return to the session', treatment: 'close', start: pose, finish: pose })
  narration.push({ at: at + 1.6, text: 'Science, Open to All', role: 'signoff' })
  return {
    title: plan.title,
    titleLines: [plan.title],
    series: 'Open-Science',
    shots,
    narration,
    soundCues,
    duration: at + 3
  }
}
