/* eslint-disable @typescript-eslint/explicit-function-return-type */
import * as T from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { cutaway } from '../scripts/model.mjs'
import { panel, daylight } from '../scripts/spatial.mjs'

async function start() {
  const data = JSON.parse(document.getElementById('scene-resources').textContent)
  const scene = new T.Scene()
  const camera = new T.PerspectiveCamera(32, innerWidth / innerHeight, 0.001, 2)
  const renderer = new T.WebGLRenderer({
    canvas: document.querySelector('canvas'),
    alpha: true,
    antialias: true
  })
  renderer.setPixelRatio(Math.min(2, devicePixelRatio))
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = T.PCFShadowMap
  renderer.toneMapping = T.ACESFilmicToneMapping
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enablePan = false
  controls.maxPolarAngle = 1.48
  controls.target.set(0, 0.025, 0)
  camera.position.set(0.095, 0.113, 0.128)
  controls.update()
  const env = new RoomEnvironment()
  const generator = new T.PMREMGenerator(renderer)
  scene.environment = generator.fromScene(env).texture
  env.dispose()
  generator.dispose()
  daylight(scene, [-1, 2, 1], 0.11)
  const { scene: group } = await new GLTFLoader().parseAsync(
    Uint8Array.from(atob(data.glb), (c) => c.charCodeAt(0)).buffer,
    ''
  )
  const [cap, sleeve, base] = ['cap', 'sleeve', 'base'].map((name) => group.getObjectByName(name))
  for (const part of [cap, sleeve, base]) {
    part.material = new T.MeshStandardMaterial({
      color: part === cap ? 0xd8a55e : part === base ? 0xbac7cc : 0x276760,
      metalness: part === sleeve ? 0.36 : 0.86,
      roughness: 0.28
    })
    part.castShadow = part.receiveShadow = true
  }
  const loader = new T.TextureLoader()
  const [map, normalMap, roughnessMap] = await Promise.all(
    ['diff', 'nor_gl', 'rough'].map((name) =>
      loader.loadAsync(data.textures['walnut/walnut_' + name + '.webp'])
    )
  )
  map.colorSpace = T.SRGBColorSpace
  const bench = panel(
    [0.119, 0.009, 0.104],
    new T.MeshStandardMaterial({ map, normalMap, roughnessMap }),
    [0, -0.0045, 0],
    0.003
  )
  const floor = panel([1, 0.01, 1], new T.ShadowMaterial({ opacity: 0.15 }), [0, -0.014, 0])
  floor.castShadow = false
  scene.add(group, bench, floor)
  const pose = cutaway([
    { node: cap, offset: [0, 0.03, 0] },
    { node: sleeve, offset: [0, 0.015, 0] }
  ])
  const slider = document.querySelector('input')
  function draw() {
    pose(slider.valueAsNumber / 100)
    renderer.render(scene, camera)
  }
  function resize() {
    renderer.setSize(innerWidth, innerHeight)
    camera.aspect = innerWidth / innerHeight
    camera.updateProjectionMatrix()
    controls.minDistance = 0.068
    controls.maxDistance = 0.45
    camera.position
      .sub(controls.target)
      .setLength(0.22 / Math.min(1, camera.aspect * 1.65))
      .add(controls.target)
    controls.update()
    draw()
  }
  slider.oninput = draw
  controls.addEventListener('change', draw)
  window.addEventListener('resize', resize)
  window.addEventListener('science-reader-change', (e) => {
    controls.enabled = !e.detail.open
  })
  document.querySelector('button').onclick = () =>
    window.dispatchEvent(
      new CustomEvent('science-inspect', { detail: { id: 'sizes', sample: 'Sleeve' } })
    )
  resize()
  document.body.dataset.ready = 'true'
}
start().catch((error) => {
  document.querySelector('h1').textContent = error.message
  throw error
})
