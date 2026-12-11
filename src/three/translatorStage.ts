import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import {
  createBrushedMetalRoughnessMap,
  createContactShadowTexture,
  createStudioFloorTexture,
  createWaveGlowTexture,
} from './proceduralTextures';
import {
  smoothDamp,
} from '../utils/audioWaveMath';
import {
  createBlinkState,
  stepBlinkState,
  triggerBlink,
} from '../utils/blinkAnimation';
import type { SpokenLanguage } from '../utils/languageDetect';

export interface StageVisualState {
  activeLang: SpokenLanguage | null;
  speakingLang: SpokenLanguage | null;
  inputEnergy: number;
  outputEnergy: number;
  isActiveSession: boolean;
  isTranslatorSpeaking: boolean;
}

export interface TranslatorStageController {
  setVisualState: (next: Partial<StageVisualState>) => void;
  dispose: () => void;
}

const WAVE_SPAN = 1.56;
const WAVE_CENTER_Y = 1.04;
const WAVE_CENTER_Z = 0.14;
const RIBBON_SEGMENTS_X = 144;
const RIBBON_SEGMENTS_Y = 16;

// Pre-allocated scratch math helpers (zero GC inside render loop)
const _box = new THREE.Box3();
const _size = new THREE.Vector3();
const _center = new THREE.Vector3();

// Spanish (Left) Apple-grade warm amber / champagne / coral-rose harmony
const _esCoreColor = new THREE.Color(0xfff7ed);
const _esMidColor = new THREE.Color(0xf59e0b);
const _esEdgeColor = new THREE.Color(0xfb7185);
const _esPeakColor = new THREE.Color(0xfde68a);

// English (Right) Apple-grade glacial cyan / sapphire / periwinkle harmony
const _enCoreColor = new THREE.Color(0xf0f9ff);
const _enMidColor = new THREE.Color(0x38bdf8);
const _enEdgeColor = new THREE.Color(0x818cf8);
const _enPeakColor = new THREE.Color(0xe0f2fe);

const RIBBON_VERTEX_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uEnergy;
  uniform float uPhase;
  uniform float uSide;
  uniform float uSpan;
  uniform float uFreqMul;
  uniform float uSpeed;
  uniform float uAmpScale;
  uniform float uThickness;

  varying vec2 vUv;

  void main() {
    vUv = uv;
    float u = uv.x;
    float v = uv.y - 0.5;

    // Raised-sine bell envelope tapers both tips cleanly to zero
    float env = pow(sin(3.14159265 * u), 1.65);

    // Smooth curvilinear spine waves in Y and subtle 3D depth twist in Z
    float flow1 = sin(u * 6.2831853 * uFreqMul - uTime * uSpeed + uPhase);
    float flow2 = cos(u * 6.2831853 * (uFreqMul * 1.65) + uTime * (uSpeed * 0.72) - uPhase * 1.25);
    float amp = (0.048 + uEnergy * 0.29) * uAmpScale * env;
    float spineY = (flow1 * 0.68 + flow2 * 0.32) * amp;

    float spineZ = sin(u * 6.2831853 * 1.35 - uTime * (uSpeed * 0.6) + uPhase) * (0.045 + uEnergy * 0.09) * env;

    // Organic lens-like width swell along the curve
    float swell = 0.5 + 0.5 * sin(u * 6.2831853 * 1.2 + uTime * (uSpeed * 0.55) + uPhase * 0.8);
    float halfThick = uThickness * (0.58 + 0.42 * swell + uEnergy * 1.35) * env;

    vec3 displaced;
    displaced.x = (u - 0.5) * uSpan * uSide;
    displaced.y = spineY + v * 2.0 * halfThick;
    displaced.z = spineZ + v * 0.055 * sin(u * 6.2831853 + uPhase);

    gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
  }
`;

const RIBBON_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uEnergy;
  uniform float uPhase;
  uniform float uOpacity;
  uniform vec3 uColorCore;
  uniform vec3 uColorMid;
  uniform vec3 uColorEdge;
  uniform vec3 uColorPeak;

  varying vec2 vUv;

  void main() {
    float d = abs(vUv.y - 0.5) * 2.0;

    // Seamless tip fade so endpoints dissolve effortlessly into dark space
    float tipFade = smoothstep(0.0, 0.14, vUv.x) * smoothstep(1.0, 0.86, vUv.x);

    // Translucent frosted optical glass body + anti-aliased liquid-glass meniscus rim
    float bodyGlow = pow(max(0.0, 1.0 - d), 1.9) * 0.42;
    float edgeRim = smoothstep(0.44, 0.88, d) * (1.0 - smoothstep(0.88, 1.0, d));
    float innerFilament = exp(-d * d * 10.5) * 0.56;

    // Subtle Apple-style longitudinal iridescent gradient
    float shimmer = 0.5 + 0.5 * sin(vUv.x * 4.4 - uTime * 1.35 + uPhase);
    vec3 gradientCol = mix(uColorMid, uColorEdge, shimmer * 0.68);
    vec3 col = mix(gradientCol, uColorCore, innerFilament);
    col = mix(col, uColorPeak, edgeRim * (0.62 + 0.38 * clamp(uEnergy, 0.0, 1.0)));

    float intensity = bodyGlow + edgeRim * 0.92 + innerFilament * 0.62;
    float energyGain = mix(0.68, 1.25, clamp(uEnergy, 0.0, 1.0));
    float alpha = clamp(intensity * tipFade * energyGain * uOpacity, 0.0, 0.94);

    gl_FragColor = vec4(col, alpha);
  }
`;

function detectSoftwareWebGL(): boolean {
  try {
    const probeCanvas = document.createElement('canvas');
    const gl = probeCanvas.getContext('webgl2');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) ?? '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

interface RibbonLayerSpec {
  freqMul: number;
  speedScale: number;
  ampScale: number;
  thickness: number;
  opacity: number;
  phaseOffset: number;
  zOffset: number;
}

const RIBBON_SPECS: RibbonLayerSpec[] = [
  // Primary sweeping fluid optical ribbon
  {
    freqMul: 1.35,
    speedScale: 1.0,
    ampScale: 1.0,
    thickness: 0.115,
    opacity: 0.74,
    phaseOffset: 0.0,
    zOffset: 0.02,
  },
  // Counter-harmonic translucent veil
  {
    freqMul: 1.85,
    speedScale: 0.82,
    ampScale: 0.88,
    thickness: 0.155,
    opacity: 0.42,
    phaseOffset: 2.15,
    zOffset: -0.025,
  },
  // Secondary sculptural acoustic fold
  {
    freqMul: 2.4,
    speedScale: 1.24,
    ampScale: 0.74,
    thickness: 0.08,
    opacity: 0.55,
    phaseOffset: 4.1,
    zOffset: 0.04,
  },
  // Smooth luminous liquid filament spine (anti-aliased thickness)
  {
    freqMul: 1.35,
    speedScale: 1.0,
    ampScale: 1.04,
    thickness: 0.026,
    opacity: 0.88,
    phaseOffset: 0.0,
    zOffset: 0.055,
  },
];

interface LateralWaveRig {
  group: THREE.Group;
  ribbonMaterials: THREE.ShaderMaterial[];
  glowMat: THREE.MeshBasicMaterial;
  accentLight: THREE.PointLight;
  wavePhaseTime: number;
}

export function mountTranslatorStage(
  container: HTMLElement,
  onContextLostChange?: (lost: boolean) => void,
): TranslatorStageController {
  const isSoftwareGl = detectSoftwareWebGL();
  const width = Math.max(container.clientWidth, 1);
  const height = Math.max(container.clientHeight, 1);

  const renderer = new THREE.WebGLRenderer({
    antialias: !isSoftwareGl,
    powerPreference: 'high-performance',
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.72;
  renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
  renderer.setSize(width, height);
  renderer.shadowMap.enabled = !isSoftwareGl;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.domElement.style.display = 'block';
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  renderer.domElement.style.touchAction = 'none';
  container.appendChild(renderer.domElement);

  const handleContextLost = (e: Event) => {
    e.preventDefault();
    onContextLostChange?.(true);
  };
  const handleContextRestored = () => {
    onContextLostChange?.(false);
  };
  renderer.domElement.addEventListener('webglcontextlost', handleContextLost);
  renderer.domElement.addEventListener('webglcontextrestored', handleContextRestored);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x060911);
  scene.fog = new THREE.FogExp2(0x060911, 0.056);

  // Studio environment reflections
  const pmremGenerator = new THREE.PMREMGenerator(renderer);
  const roomEnv = new RoomEnvironment();
  const envTex = pmremGenerator.fromScene(roomEnv, 0.04).texture;
  scene.environment = envTex;
  roomEnv.dispose();
  pmremGenerator.dispose();

  const camera = new THREE.PerspectiveCamera(34, width / height, 0.1, 40);
  camera.position.set(0, 1.24, 5.05);

  // Constrained Subtle 3D Camera Controls (margins left/right, up/down, gentle zoom)
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0.96, 0);
  controls.enableDamping = !isSoftwareGl;
  controls.dampingFactor = 0.065;
  controls.enablePan = false;
  controls.enableRotate = true;
  controls.enableZoom = true;
  controls.rotateSpeed = 0.38;
  controls.zoomSpeed = 0.45;
  controls.minAzimuthAngle = -0.22;
  controls.maxAzimuthAngle = 0.22;
  controls.minPolarAngle = 1.32;
  controls.maxPolarAngle = 1.58;
  controls.minDistance = 4.6;
  controls.maxDistance = 5.85;
  controls.update();

  // Procedural Textures & Shared Materials
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const brushedRoughMap = createBrushedMetalRoughnessMap();
  const floorTex = createStudioFloorTexture(maxAniso);
  const shadowTex = createContactShadowTexture();
  const esGlowTex = createWaveGlowTexture('245, 158, 11');
  const enGlowTex = createWaveGlowTexture('56, 189, 248');

  const disposables: { dispose: () => void }[] = [
    brushedRoughMap,
    floorTex,
    shadowTex,
    esGlowTex,
    enGlowTex,
    envTex,
  ];

  // Calibrated 3-Point Warm/Cool Studio Lighting Rig (sculpted shading, no white washout)
  const hemiLight = new THREE.HemisphereLight(0x7ab8e8, 0x060a12, 0.28);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xffdfb8, 0.72);
  keyLight.position.set(4.6, 4.1, 1.4);
  keyLight.castShadow = !isSoftwareGl;
  keyLight.shadow.mapSize.set(1024, 1024);
  keyLight.shadow.camera.near = 0.5;
  keyLight.shadow.camera.far = 14;
  keyLight.shadow.camera.left = -4;
  keyLight.shadow.camera.right = 4;
  keyLight.shadow.camera.top = 4;
  keyLight.shadow.camera.bottom = -4;
  keyLight.shadow.bias = -0.0005;
  keyLight.shadow.normalBias = 0.02;
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight(0x7daee8, 0.18);
  fillLight.position.set(-4.0, 2.0, 2.0);
  scene.add(fillLight);

  const rimLight = new THREE.DirectionalLight(0x38bdf8, 1.15);
  rimLight.position.set(-2.5, 3.2, -3.6);
  scene.add(rimLight);

  // Grounded Studio Floor
  const floorGeo = new THREE.CircleGeometry(16, 64);
  floorGeo.rotateX(-Math.PI / 2);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: floorTex,
    roughness: 0.8,
    metalness: 0.16,
  });
  const floorMesh = new THREE.Mesh(floorGeo, floorMat);
  floorMesh.position.y = 0;
  floorMesh.receiveShadow = !isSoftwareGl;
  scene.add(floorMesh);
  disposables.push(floorGeo, floorMat);

  // Contact Shadow Disc beneath Pedestal
  const contactGeo = new THREE.CircleGeometry(1.12, 48);
  contactGeo.rotateX(-Math.PI / 2);
  const contactMat = new THREE.MeshBasicMaterial({
    map: shadowTex,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
  });
  const contactMesh = new THREE.Mesh(contactGeo, contactMat);
  contactMesh.position.y = 0.015;
  scene.add(contactMesh);
  disposables.push(contactGeo, contactMat);

  // =========================================================================
  // CENTRAL PEDESTAL + UPLOADED 3D CHARACTER GLB (/models/avatar.glb)
  // =========================================================================
  const translatorRoot = new THREE.Group();
  translatorRoot.position.set(0, 0, 0);
  scene.add(translatorRoot);

  const obsidianMat = new THREE.MeshStandardMaterial({
    color: 0x111827,
    roughness: 0.64,
    metalness: 0.35,
  });
  const titaniumMat = new THREE.MeshStandardMaterial({
    color: 0xcbd5e1,
    roughness: 0.22,
    roughnessMap: brushedRoughMap,
    metalness: 0.9,
  });
  const champagneGoldMat = new THREE.MeshStandardMaterial({
    color: 0xe2bc82,
    roughness: 0.2,
    roughnessMap: brushedRoughMap,
    metalness: 0.94,
  });
  const vocalHaloMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x38bdf8,
    emissiveIntensity: 0.35,
    roughness: 0.18,
    metalness: 0.75,
  });

  disposables.push(obsidianMat, titaniumMat, champagneGoldMat, vocalHaloMat);

  const plinthPoints = [
    new THREE.Vector2(0, 0),
    new THREE.Vector2(0.68, 0),
    new THREE.Vector2(0.65, 0.07),
    new THREE.Vector2(0.54, 0.12),
    new THREE.Vector2(0.5, 0.24),
    new THREE.Vector2(0.46, 0.3),
    new THREE.Vector2(0, 0.3),
  ];
  const plinthGeo = new THREE.LatheGeometry(plinthPoints, 48);
  const plinthMesh = new THREE.Mesh(plinthGeo, obsidianMat);
  plinthMesh.castShadow = !isSoftwareGl;
  plinthMesh.receiveShadow = !isSoftwareGl;
  translatorRoot.add(plinthMesh);
  disposables.push(plinthGeo);

  const plinthRingGeo = new THREE.TorusGeometry(0.545, 0.016, 16, 64);
  plinthRingGeo.rotateX(Math.PI / 2);
  const plinthRing = new THREE.Mesh(plinthRingGeo, champagneGoldMat);
  plinthRing.position.y = 0.12;
  translatorRoot.add(plinthRing);
  disposables.push(plinthRingGeo);

  const vocalHaloGeo = new THREE.TorusGeometry(0.47, 0.011, 12, 64);
  vocalHaloGeo.rotateX(Math.PI / 2);
  const vocalHaloMesh = new THREE.Mesh(vocalHaloGeo, vocalHaloMat);
  vocalHaloMesh.position.y = 0.302;
  translatorRoot.add(vocalHaloMesh);
  disposables.push(vocalHaloGeo);

  const orbitRingGeo = new THREE.TorusGeometry(0.78, 0.008, 12, 72);
  orbitRingGeo.rotateX(Math.PI / 2);
  const orbitRing = new THREE.Mesh(orbitRingGeo, titaniumMat);
  orbitRing.position.y = 0.08;
  orbitRing.rotation.z = 0.05;
  translatorRoot.add(orbitRing);
  disposables.push(orbitRingGeo);

  const avatarRig = new THREE.Group();
  avatarRig.position.set(0, 0.3, 0);
  translatorRoot.add(avatarRig);

  let avatarLoaded = false;
  let avatarReveal = 0.88;
  const TARGET_AVATAR_HEIGHT = 1.44;

  const blinkUniform = { value: 0 };

  const gltfLoader = new GLTFLoader();
  gltfLoader.load(
    '/models/avatar.glb',
    (gltf) => {
      if (disposed) return;
      const model = gltf.scene;

      _box.setFromObject(model);
      _box.getSize(_size);
      const heightSpan = Math.max(_size.y, 0.001);
      model.scale.setScalar(TARGET_AVATAR_HEIGHT / heightSpan);

      model.updateMatrixWorld(true);
      _box.setFromObject(model);
      _box.getCenter(_center);
      model.position.x -= _center.x;
      model.position.z -= _center.z;
      model.position.y -= _box.min.y;

      model.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) {
          const mesh = child as THREE.Mesh;
          mesh.castShadow = !isSoftwareGl;
          mesh.receiveShadow = !isSoftwareGl;
          if (mesh.geometry) disposables.push(mesh.geometry);

          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const mat of mats) {
            if (!mat) continue;
            disposables.push(mat);
            const stdMat = mat as THREE.MeshStandardMaterial;
            if (stdMat.map) {
              stdMat.map.colorSpace = THREE.SRGBColorSpace;
              stdMat.map.anisotropy = maxAniso;
              disposables.push(stdMat.map);
            }
            if (stdMat.normalMap) {
              stdMat.normalMap.anisotropy = maxAniso;
              disposables.push(stdMat.normalMap);
            }
            if (stdMat.roughnessMap) {
              disposables.push(stdMat.roughnessMap);
            }
            stdMat.envMapIntensity = 0.14;
            stdMat.roughness = Math.max(stdMat.roughness ?? 0.88, 0.85);
            stdMat.color.multiplyScalar(0.84);

            stdMat.customProgramCacheKey = () => 'kui-anatomical-blink-v1';
            stdMat.onBeforeCompile = (shader) => {
              shader.uniforms.uBlink = blinkUniform;

              shader.vertexShader =
                'varying vec3 vKuiModelPos;\nvarying vec3 vKuiModelNormal;\n' +
                shader.vertexShader.replace(
                  '#include <begin_vertex>',
                  `#include <begin_vertex>
                   vKuiModelPos = position;
                   vKuiModelNormal = normal;`,
                );

              shader.fragmentShader =
                'uniform float uBlink;\nvarying vec3 vKuiModelPos;\nvarying vec3 vKuiModelNormal;\n' +
                shader.fragmentShader.replace(
                  '#include <map_fragment>',
                  `#include <map_fragment>
                   if (uBlink > 0.002 && vKuiModelPos.z > 0.175 && vKuiModelNormal.z > 0.35) {
                     vec2 dL = vec2((vKuiModelPos.x + 0.145) / 0.072, (vKuiModelPos.y - 0.657) / 0.062);
                     vec2 dR = vec2((vKuiModelPos.x - 0.098) / 0.070, (vKuiModelPos.y - 0.657) / 0.062);
                     float dist2L = dot(dL, dL);
                     float dist2R = dot(dR, dR);
                     vec2 dEye = dist2L < dist2R ? dL : dR;
                     float dist2 = min(dist2L, dist2R);

                     if (dist2 < 1.22) {
                       float ex = clamp(dEye.x, -1.0, 1.0);
                       float ey = dEye.y;

                       float meetY = -0.24 + 0.22 * ex * ex;
                       float upperStart = 1.12 - 0.16 * ex * ex;
                       float lowerStart = -1.12 + 0.14 * ex * ex;

                       float upperY = mix(upperStart, meetY, uBlink);
                       float lowerY = mix(lowerStart, meetY, uBlink);

                       float socketMask = 1.0 - smoothstep(0.92, 1.18, dist2);
                       float upperCover = smoothstep(upperY - 0.055, upperY + 0.025, ey);
                       float lowerCover = 1.0 - smoothstep(lowerY - 0.025, lowerY + 0.055, ey);
                       float lidCover = clamp(max(upperCover, lowerCover) * socketMask, 0.0, 1.0);

                       // Soft cast shadow from closing upper eyelid onto eyeball surface
                       float eyeballShadow = smoothstep(upperY - 0.24, upperY - 0.02, ey) * (1.0 - upperCover);
                       diffuseColor.rgb *= 1.0 - eyeballShadow * socketMask * (0.28 * uBlink);

                       // Linear sRGB peach skin matched to Kui's face texture * diffuse multiplier
                       vec3 lidSkinBase = vec3(0.818, 0.620, 0.406) * diffuse;
                       float domeShade = 0.94 + 0.09 * smoothstep(-0.4, 0.6, ey) - 0.07 * ex * ex;
                       vec3 lidSkin = lidSkinBase * domeShade;

                       float creaseDist = abs(ey - upperY);
                       float lashDist = abs(ey - meetY);
                       float activeLashDist = mix(creaseDist, lashDist, smoothstep(0.78, 1.0, uBlink));
                       float lashLine = (1.0 - smoothstep(0.014, 0.072, activeLashDist)) * socketMask * smoothstep(0.08, 0.42, uBlink);

                       vec3 lashColor = vec3(0.095, 0.048, 0.028) * diffuse;
                       vec3 finalLidColor = mix(lidSkin, lashColor, lashLine * 0.9);

                       float foldShadow = (1.0 - smoothstep(0.04, 0.18, abs(ey - upperY - 0.06))) * socketMask * uBlink;
                       finalLidColor *= 1.0 - foldShadow * 0.08;

                       diffuseColor.rgb = mix(diffuseColor.rgb, finalLidColor, lidCover);
                     }
                   }`,
                );
            };
          }
        }
      });

      avatarRig.add(model);
      avatarLoaded = true;
      container.dataset.avatarLoaded = '1';
    },
    undefined,
    (err) => {
      console.error('Error loading /models/avatar.glb:', err);
    },
  );

  // =========================================================================
  // APPLE NEXT-GEN MINIMALIST CURVILINEAR LIQUID-SILK RIBBON SOUNDWAVES
  // (Zero bars, zero dots, zero mechanical brackets — pure fluid curves)
  // =========================================================================
  const ribbonGeo = new THREE.PlaneGeometry(WAVE_SPAN, 1, RIBBON_SEGMENTS_X, RIBBON_SEGMENTS_Y);
  const glowPlaneGeo = new THREE.PlaneGeometry(WAVE_SPAN + 0.65, 1.05);
  disposables.push(ribbonGeo, glowPlaneGeo);

  function createLateralWaveRig(
    side: -1 | 1,
    basePhase: number,
    coreCol: THREE.Color,
    midCol: THREE.Color,
    edgeCol: THREE.Color,
    peakCol: THREE.Color,
    glowTex: THREE.CanvasTexture,
  ): LateralWaveRig {
    const group = new THREE.Group();
    scene.add(group);

    const ribbonMaterials: THREE.ShaderMaterial[] = [];

    for (let r = 0; r < RIBBON_SPECS.length; r++) {
      const spec = RIBBON_SPECS[r];
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uTime: { value: 0 },
          uEnergy: { value: 0 },
          uPhase: { value: basePhase + spec.phaseOffset },
          uSide: { value: side },
          uSpan: { value: WAVE_SPAN },
          uFreqMul: { value: spec.freqMul },
          uSpeed: { value: 1.55 * spec.speedScale },
          uAmpScale: { value: spec.ampScale },
          uThickness: { value: spec.thickness },
          uOpacity: { value: spec.opacity },
          uColorCore: { value: coreCol },
          uColorMid: { value: midCol },
          uColorEdge: { value: edgeCol },
          uColorPeak: { value: peakCol },
        },
        vertexShader: RIBBON_VERTEX_SHADER,
        fragmentShader: RIBBON_FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
      });

      const ribbonMesh = new THREE.Mesh(ribbonGeo, mat);
      ribbonMesh.position.set(0, WAVE_CENTER_Y, WAVE_CENTER_Z + spec.zOffset);
      ribbonMesh.renderOrder = 10 + r;
      ribbonMesh.frustumCulled = false;
      group.add(ribbonMesh);

      ribbonMaterials.push(mat);
      disposables.push(mat);
    }

    // Whisper-soft ambient aura behind the curvilinear glass ribbons
    const glowMat = new THREE.MeshBasicMaterial({
      map: glowTex,
      transparent: true,
      opacity: 0.14,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const glowPlane = new THREE.Mesh(glowPlaneGeo, glowMat);
    glowPlane.position.set(0, WAVE_CENTER_Y, WAVE_CENTER_Z - 0.14);
    group.add(glowPlane);
    disposables.push(glowMat);

    const accentLight = new THREE.PointLight(midCol.getHex(), 0.28, 3.8, 2);
    accentLight.position.set(0, WAVE_CENTER_Y, 0.72);
    group.add(accentLight);

    return {
      group,
      ribbonMaterials,
      glowMat,
      accentLight,
      wavePhaseTime: 0,
    };
  }

  const esRig = createLateralWaveRig(
    -1,
    0.0,
    _esCoreColor,
    _esMidColor,
    _esEdgeColor,
    _esPeakColor,
    esGlowTex,
  );
  const enRig = createLateralWaveRig(
    1,
    1.75,
    _enCoreColor,
    _enMidColor,
    _enEdgeColor,
    _enPeakColor,
    enGlowTex,
  );

  // Position curvilinear waves cleanly toward the outer left/right screen edges
  const updateCameraFraming = (w: number, h: number) => {
    const aspect = w / Math.max(h, 1);
    camera.aspect = aspect;

    const baseZ =
      aspect < 1.35
        ? Math.min(6.0, 5.0 + (1.35 - aspect) * 1.45)
        : aspect >= 1.85
          ? 5.35
          : 5.05;
    // Preserve current azimuth/polar offsets while updating base distance smoothly on resize
    const currentDist = camera.position.distanceTo(controls.target);
    if (Math.abs(currentDist - baseZ) > 0.05 && currentDist > 0.1) {
      camera.position
        .sub(controls.target)
        .normalize()
        .multiplyScalar(baseZ)
        .add(controls.target);
    }
    camera.updateProjectionMatrix();

    // Compute exact visible horizontal span at WAVE_CENTER_Z so waves sit closer to screen edges
    const halfFovRad = THREE.MathUtils.degToRad(camera.fov * 0.5);
    const distToWavePlane = Math.max(2.0, baseZ - WAVE_CENTER_Z);
    const visibleHalfW = Math.tan(halfFovRad) * distToWavePlane * aspect;

    // Compact slightly only on narrow portrait viewports so waves never overlap Kui or clip off-screen
    const waveScaleX = aspect < 1.15 ? Math.max(0.54, aspect * 0.74) : 1.0;
    const actualHalfSpan = (WAVE_SPAN * waveScaleX) * 0.5;
    const outerEdgeMargin = aspect >= 1.5 ? 0.34 : 0.16;
    const minSafeCenterX = 0.88 + actualHalfSpan;
    const desiredEdgeCenterX = Math.max(
      minSafeCenterX,
      visibleHalfW - outerEdgeMargin - actualHalfSpan,
    );

    esRig.group.scale.set(waveScaleX, 1, 1);
    enRig.group.scale.set(waveScaleX, 1, 1);
    esRig.group.position.x = -desiredEdgeCenterX;
    enRig.group.position.x = desiredEdgeCenterX;
  };
  updateCameraFraming(width, height);

  if (!isSoftwareGl) {
    renderer.compile(scene, camera);
  }

  const state: StageVisualState = {
    activeLang: null,
    speakingLang: null,
    inputEnergy: 0,
    outputEnergy: 0,
    isActiveSession: false,
    isTranslatorSpeaking: false,
  };

  let dampedEsEnergy = 0;
  let dampedEnEnergy = 0;
  let dampedVoiceEnergy = 0;
  let orbitAngle = 0;

  const blinkParam = new URLSearchParams(window.location.search).get('blink');
  const blinkOverride =
    blinkParam === 'closed' ? 1.0 : blinkParam === 'half' ? 0.56 : null;
  const blinkState = createBlinkState(1.2, 20261211);
  let prevTranslatorSpeaking = false;
  let prevActiveLang: SpokenLanguage | null = null;

  let lastTimeMs = performance.now();
  let elapsedSec = 0;
  let frameId = 0;
  let disposed = false;

  function updateLateralWaveRig(
    rig: LateralWaveRig,
    dt: number,
    energy: number,
  ) {
    // Fluidly accelerate wave drift speed during active speech without jumping phase
    const flowRate = 0.85 + energy * 3.1;
    rig.wavePhaseTime += dt * flowRate;

    for (let r = 0; r < rig.ribbonMaterials.length; r++) {
      const mat = rig.ribbonMaterials[r];
      mat.uniforms.uTime.value = rig.wavePhaseTime;
      mat.uniforms.uEnergy.value = energy;
    }

    rig.glowMat.opacity = 0.09 + energy * 0.38;
    rig.accentLight.intensity = 0.22 + energy * 1.35;
  }

  function updateScene(dt: number, elapsed: number) {
    if (controls.enableDamping) {
      controls.update();
    }

    const userSpeaking = state.isActiveSession && !state.isTranslatorSpeaking;
    const translatorSpeaking = state.isActiveSession && state.isTranslatorSpeaking;

    const esUserActive = userSpeaking && state.activeLang === 'es' && state.inputEnergy > 0.02;
    const enUserActive = userSpeaking && state.activeLang === 'en' && state.inputEnergy > 0.02;

    const esBotActive = translatorSpeaking && state.speakingLang === 'es';
    const enBotActive = translatorSpeaking && state.speakingLang === 'en';

    const preClassifyRipple =
      userSpeaking && !state.activeLang && state.inputEnergy > 0.05;

    const esTargetEnergy = esBotActive
      ? Math.max(0.28, state.outputEnergy)
      : esUserActive
        ? Math.max(0.24, state.inputEnergy)
        : preClassifyRipple
          ? state.inputEnergy * 0.42
          : 0;

    const enTargetEnergy = enBotActive
      ? Math.max(0.28, state.outputEnergy)
      : enUserActive
        ? Math.max(0.24, state.inputEnergy)
        : preClassifyRipple
          ? state.inputEnergy * 0.42
          : 0;

    dampedEsEnergy = smoothDamp(dampedEsEnergy, esTargetEnergy, 14, dt);
    dampedEnEnergy = smoothDamp(dampedEnEnergy, enTargetEnergy, 14, dt);

    updateLateralWaveRig(esRig, dt, dampedEsEnergy);
    updateLateralWaveRig(enRig, dt, dampedEnEnergy);

    // Central GLB Character Kinematics
    const voiceTarget = state.isTranslatorSpeaking
      ? Math.max(0.2, Math.min(1, state.outputEnergy * 1.3))
      : 0;
    dampedVoiceEnergy = smoothDamp(dampedVoiceEnergy, voiceTarget, 18, dt);

    if (avatarLoaded) {
      avatarReveal = smoothDamp(avatarReveal, 1, 9, dt);
    }

    if (
      state.isTranslatorSpeaking !== prevTranslatorSpeaking ||
      (state.activeLang && state.activeLang !== prevActiveLang)
    ) {
      triggerBlink(blinkState, state.isTranslatorSpeaking);
      prevTranslatorSpeaking = state.isTranslatorSpeaking;
      prevActiveLang = state.activeLang;
    }

    const blinkValue = blinkOverride ?? stepBlinkState(blinkState, dt);
    blinkUniform.value = blinkValue;

    const bobPhase = elapsed * (state.isTranslatorSpeaking ? 5.2 : 2.3);
    const bobLift = (0.5 + 0.5 * Math.sin(bobPhase)) * (state.isTranslatorSpeaking ? 0.042 : 0.024);
    avatarRig.position.y = 0.3 + bobLift;

    const breathWave = Math.sin(elapsed * 2.3);
    const speakCadence = Math.sin(elapsed * 10.5) * dampedVoiceEnergy;
    const stretchY = 1 + breathWave * 0.018 + speakCadence * 0.032;
    const squashXZ = 1 / Math.sqrt(stretchY);

    avatarRig.scale.set(
      avatarReveal * squashXZ,
      avatarReveal * stretchY,
      avatarReveal * squashXZ,
    );

    const idleYaw =
      Math.sin(elapsed * 0.95) * 0.095 + Math.sin(elapsed * 0.43) * 0.045;
    const targetYaw =
      state.activeLang === 'es'
        ? -0.16 + Math.sin(elapsed * 2.4) * 0.03
        : state.activeLang === 'en'
          ? 0.16 + Math.sin(elapsed * 2.4) * 0.03
          : idleYaw;
    const targetPitch = state.isTranslatorSpeaking
      ? Math.sin(elapsed * 6.8) * (0.028 + dampedVoiceEnergy * 0.032)
      : Math.sin(elapsed * 2.3) * 0.028;
    const targetRoll = state.isTranslatorSpeaking
      ? Math.sin(elapsed * 3.4) * 0.038
      : Math.sin(elapsed * 1.45 + 0.5) * 0.045;

    avatarRig.rotation.y = smoothDamp(avatarRig.rotation.y, targetYaw, 5.0, dt);
    avatarRig.rotation.x = smoothDamp(avatarRig.rotation.x, targetPitch, 6.0, dt);
    avatarRig.rotation.z = smoothDamp(avatarRig.rotation.z, targetRoll, 4.8, dt);

    if (state.isTranslatorSpeaking && state.speakingLang === 'es') {
      vocalHaloMat.color.lerp(_esMidColor, 0.16);
      vocalHaloMat.emissive.lerp(_esMidColor, 0.16);
    } else if (state.isTranslatorSpeaking && state.speakingLang === 'en') {
      vocalHaloMat.color.lerp(_enMidColor, 0.16);
      vocalHaloMat.emissive.lerp(_enMidColor, 0.16);
    } else {
      vocalHaloMat.color.lerp(_enMidColor, 0.08);
      vocalHaloMat.emissive.lerp(_enMidColor, 0.08);
    }
    vocalHaloMat.emissiveIntensity =
      0.3 + dampedVoiceEnergy * 2.2 + (state.isActiveSession ? 0.25 : 0);

    orbitAngle += dt * (state.isActiveSession ? 0.65 : 0.22);
    orbitRing.rotation.y = orbitAngle;
  }

  function afterDraw(cb: () => void) {
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const poll = () => {
      if (disposed) return;
      const status = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
      if (status === gl.UNSIGNALED) {
        frameId = window.setTimeout(poll, 5);
      } else {
        if (sync) gl.deleteSync(sync);
        frameId = window.setTimeout(cb, 80);
      }
    };
    frameId = window.setTimeout(poll, 5);
  }

  function tick() {
    if (disposed) return;
    const now = performance.now();
    const dt = Math.min((now - lastTimeMs) / 1000, 0.05);
    lastTimeMs = now;
    elapsedSec += dt;

    updateScene(dt, elapsedSec);
    renderer.render(scene, camera);

    if (isSoftwareGl) {
      afterDraw(tick);
    } else {
      frameId = requestAnimationFrame(tick);
    }
  }

  tick();

  const handleResize = () => {
    if (disposed) return;
    const w = Math.max(container.clientWidth, 1);
    const h = Math.max(container.clientHeight, 1);
    updateCameraFraming(w, h);
    renderer.setSize(w, h);
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
  };
  window.addEventListener('resize', handleResize);

  return {
    setVisualState(next: Partial<StageVisualState>) {
      Object.assign(state, next);
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      controls.dispose();
      window.removeEventListener('resize', handleResize);
      renderer.domElement.removeEventListener('webglcontextlost', handleContextLost);
      renderer.domElement.removeEventListener('webglcontextrestored', handleContextRestored);
      for (const item of disposables) {
        item.dispose();
      }
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    },
  };
}
