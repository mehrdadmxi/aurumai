import { useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type { Language } from '../types.ts';
import {
  AURUM_LETTER_A_HOLE,
  AURUM_LETTER_A_OUTER,
  AURUM_LOGO_CANDLESTICKS,
  buildRegularOctagonVertices,
  resolveLaunchSplashTiming,
} from '../lib/launchLogoGeometry.ts';

interface AurumLaunchLogo3DProps {
  language: Language;
  onComplete: () => void;
}

function createBrushedBullionMaps(): {
  colorMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
} {
  const size = 256;
  const colorCanvas = document.createElement('canvas');
  colorCanvas.width = size;
  colorCanvas.height = size;
  const cCtx = colorCanvas.getContext('2d');

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d');

  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bCtx = bumpCanvas.getContext('2d');

  if (cCtx && rCtx && bCtx) {
    const grad = cCtx.createLinearGradient(0, 0, size, size);
    grad.addColorStop(0, '#f9e7a2');
    grad.addColorStop(0.35, '#e0b443');
    grad.addColorStop(0.7, '#c59220');
    grad.addColorStop(1, '#f4d97d');
    cCtx.fillStyle = grad;
    cCtx.fillRect(0, 0, size, size);

    rCtx.fillStyle = '#2d2d2d';
    rCtx.fillRect(0, 0, size, size);
    bCtx.fillStyle = '#808080';
    bCtx.fillRect(0, 0, size, size);

    for (let y = 0; y < size; y++) {
      const grain = Math.floor(24 + (Math.sin(y * 0.65) * 0.5 + 0.5) * 28);
      rCtx.fillStyle = `rgb(${grain},${grain},${grain})`;
      rCtx.fillRect(0, y, size, 1);

      const b = Math.floor(122 + Math.sin(y * 0.9) * 10);
      bCtx.fillStyle = `rgb(${b},${b},${b})`;
      bCtx.fillRect(0, y, size, 1);
    }
  }

  const colorMap = new THREE.CanvasTexture(colorCanvas);
  colorMap.colorSpace = THREE.SRGBColorSpace;
  colorMap.wrapS = THREE.RepeatWrapping;
  colorMap.wrapT = THREE.RepeatWrapping;

  const roughnessMap = new THREE.CanvasTexture(roughCanvas);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;

  return { colorMap, roughnessMap, bumpMap };
}

function createExtrudedShapeFromPoints(
  points: ReadonlyArray<{ x: number; y: number }>,
  holePoints?: ReadonlyArray<{ x: number; y: number }>
): THREE.Shape {
  const shape = new THREE.Shape();
  shape.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    shape.lineTo(points[i].x, points[i].y);
  }
  shape.closePath();

  if (holePoints && holePoints.length >= 3) {
    const hole = new THREE.Path();
    hole.moveTo(holePoints[0].x, holePoints[0].y);
    for (let i = 1; i < holePoints.length; i++) {
      hole.lineTo(holePoints[i].x, holePoints[i].y);
    }
    hole.closePath();
    shape.holes.push(hole);
  }
  return shape;
}

export function AurumLaunchLogo3D({ language, onComplete }: AurumLaunchLogo3DProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [exiting, setExiting] = useState(false);
  const [webglFailed, setWebglFailed] = useState(false);
  const completedRef = useRef(false);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const timing = resolveLaunchSplashTiming(reducedMotion);

  const triggerExit = useCallback(() => {
    if (completedRef.current) return;
    completedRef.current = true;
    setExiting(true);
    window.setTimeout(() => {
      onCompleteRef.current();
    }, timing.fadeMs);
  }, [timing.fadeMs]);

  const holdStartedRef = useRef(false);
  const autoTimerRef = useRef<number | null>(null);

  const startHoldTimer = useCallback(() => {
    if (holdStartedRef.current) return;
    holdStartedRef.current = true;
    autoTimerRef.current = window.setTimeout(() => {
      triggerExit();
    }, timing.holdMs);
  }, [timing.holdMs, triggerExit]);

  useEffect(() => {
    const safetyTimer = window.setTimeout(() => {
      startHoldTimer();
    }, 3500);
    return () => {
      window.clearTimeout(safetyTimer);
      if (autoTimerRef.current !== null) {
        window.clearTimeout(autoTimerRef.current);
      }
    };
  }, [startHoldTimer]);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const isSoftwareGl = (() => {
      try {
        const probe = document.createElement('canvas');
        const gl = probe.getContext('webgl2');
        if (!gl) return true;
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
        const gpu = String(gl.getParameter(param));
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
      } catch {
        return true;
      }
    })();

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: !isSoftwareGl,
        alpha: true,
        powerPreference: 'high-performance',
      });
    } catch {
      setWebglFailed(true);
      startHoldTimer();
      return;
    }

    const width = Math.max(120, container.clientWidth);
    const height = Math.max(120, container.clientHeight);

    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.24;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height, false);
    renderer.shadowMap.enabled = false;
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(36, width / height, 0.1, 50);
    camera.position.set(0, 0.04, 5.4);

    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const envTex = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    pmremGenerator.dispose();

    // 3-point luxury studio rig + animated sweeping specular highlight
    const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x1a1204, 0.85);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xffebb5, 2.75);
    keyLight.position.set(3.5, 4.5, 5);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0xd4af37, 1.85);
    rimLight.position.set(-4.2, -2.2, -3.5);
    scene.add(rimLight);

    const sweepLight = new THREE.PointLight(0xfff5d1, 4.2, 12, 1.6);
    sweepLight.position.set(-2.6, 1.4, 2.8);
    scene.add(sweepLight);

    const { colorMap, roughnessMap, bumpMap } = createBrushedBullionMaps();
    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    colorMap.anisotropy = maxAniso;
    roughnessMap.anisotropy = maxAniso;
    bumpMap.anisotropy = maxAniso;

    const bullionGoldMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(0xf1cb63),
      map: colorMap,
      roughnessMap,
      bumpMap,
      bumpScale: 0.008,
      metalness: 0.96,
      roughness: 0.18,
      clearcoat: 0.48,
      clearcoatRoughness: 0.1,
      anisotropy: 0.72,
      envMapIntensity: 1.5,
    });

    const champagneAccentMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(0xfff0b3),
      emissive: new THREE.Color(0x4a3306),
      emissiveIntensity: 0.25,
      metalness: 0.96,
      roughness: 0.14,
      clearcoat: 0.65,
      clearcoatRoughness: 0.08,
      envMapIntensity: 1.7,
    });

    const obsidianPlateMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x090a0e),
      metalness: 0.35,
      roughness: 0.68,
      envMapIntensity: 0.75,
    });

    const medallionGroup = new THREE.Group();
    scene.add(medallionGroup);

    const disposables: Array<{ dispose: () => void }> = [
      bullionGoldMat,
      champagneAccentMat,
      obsidianPlateMat,
      colorMap,
      roughnessMap,
      bumpMap,
      envTex,
    ];

    // 1. Beveled Outer Gold Octagon Ring
    const outerOctVerts = buildRegularOctagonVertices(1.46, false);
    const innerOctVerts = buildRegularOctagonVertices(1.24, true);
    const frameShape = createExtrudedShapeFromPoints(outerOctVerts, innerOctVerts);
    const frameGeo = new THREE.ExtrudeGeometry(frameShape, {
      depth: 0.16,
      bevelEnabled: true,
      bevelThickness: 0.055,
      bevelSize: 0.04,
      bevelSegments: 4,
    });
    frameGeo.translate(0, 0, -0.08);
    frameGeo.computeVertexNormals();
    disposables.push(frameGeo);
    const frameMesh = new THREE.Mesh(frameGeo, bullionGoldMat);
    medallionGroup.add(frameMesh);

    // 2. Inner Recessed Obsidian Octagonal Backing Medallion
    const plateVerts = buildRegularOctagonVertices(1.25, false);
    const plateShape = createExtrudedShapeFromPoints(plateVerts);
    const plateGeo = new THREE.ExtrudeGeometry(plateShape, {
      depth: 0.08,
      bevelEnabled: true,
      bevelThickness: 0.02,
      bevelSize: 0.015,
      bevelSegments: 2,
    });
    plateGeo.translate(0, 0, -0.07);
    disposables.push(plateGeo);
    const plateMesh = new THREE.Mesh(plateGeo, obsidianPlateMat);
    medallionGroup.add(plateMesh);

    // 3. 3D Extruded Beveled Letter "A"
    const letterAShape = createExtrudedShapeFromPoints(AURUM_LETTER_A_OUTER, AURUM_LETTER_A_HOLE);
    const letterAGeo = new THREE.ExtrudeGeometry(letterAShape, {
      depth: 0.14,
      bevelEnabled: true,
      bevelThickness: 0.042,
      bevelSize: 0.028,
      bevelSegments: 4,
    });
    letterAGeo.translate(0, 0, -0.02);
    letterAGeo.computeVertexNormals();
    disposables.push(letterAGeo);
    const letterAMesh = new THREE.Mesh(letterAGeo, bullionGoldMat);
    medallionGroup.add(letterAMesh);

    // 4. Twin 3D Bullish Candlesticks with Wicks & Cutout Relief Separation
    for (const candle of AURUM_LOGO_CANDLESTICKS) {
      const candleGroup = new THREE.Group();
      candleGroup.position.set(candle.x, candle.y, candle.zOffset);

      if (candle.hasCutoutHalo) {
        const haloShape = new THREE.Shape();
        const hw = (candle.bodyWidth + 0.055) / 2;
        const hh = (candle.bodyHeight + 0.055) / 2;
        haloShape.moveTo(-hw, -hh);
        haloShape.lineTo(hw, -hh);
        haloShape.lineTo(hw, hh);
        haloShape.lineTo(-hw, hh);
        haloShape.closePath();

        const haloGeo = new THREE.ExtrudeGeometry(haloShape, {
          depth: 0.06,
          bevelEnabled: false,
        });
        haloGeo.translate(0, 0, -0.035);
        disposables.push(haloGeo);
        candleGroup.add(new THREE.Mesh(haloGeo, obsidianPlateMat));
      }

      const bw = candle.bodyWidth / 2;
      const bh = candle.bodyHeight / 2;
      const bodyShape = new THREE.Shape();
      bodyShape.moveTo(-bw, -bh);
      bodyShape.lineTo(bw, -bh);
      bodyShape.lineTo(bw, bh);
      bodyShape.lineTo(-bw, bh);
      bodyShape.closePath();

      const bodyGeo = new THREE.ExtrudeGeometry(bodyShape, {
        depth: 0.11,
        bevelEnabled: true,
        bevelThickness: 0.022,
        bevelSize: 0.014,
        bevelSegments: 3,
      });
      bodyGeo.translate(0, 0, -0.02);
      bodyGeo.computeVertexNormals();
      disposables.push(bodyGeo);
      candleGroup.add(new THREE.Mesh(bodyGeo, champagneAccentMat));

      const totalWickSpan = candle.bodyHeight + candle.upperWickHeight + candle.lowerWickHeight;
      const wickCenterOffset = (candle.upperWickHeight - candle.lowerWickHeight) / 2;
      const wickGeo = new THREE.CylinderGeometry(0.016, 0.016, totalWickSpan, 12);
      disposables.push(wickGeo);
      const wickMesh = new THREE.Mesh(wickGeo, champagneAccentMat);
      wickMesh.position.set(0, wickCenterOffset, 0.03);
      candleGroup.add(wickMesh);

      medallionGroup.add(candleGroup);
    }

    // 5. Precision Outer Champagne Halo Ring (recessed cleanly behind emblem)
    const haloRingGeo = new THREE.TorusGeometry(1.76, 0.012, 16, 96);
    disposables.push(haloRingGeo);
    const haloRing = new THREE.Mesh(haloRingGeo, champagneAccentMat);
    haloRing.position.z = -0.22;
    haloRing.rotation.x = 0.12;
    haloRing.rotation.y = -0.08;
    medallionGroup.add(haloRing);

    // 6. Floating Gold Micro-Facets (InstancedMesh)
    const sparkCount = 28;
    const sparkGeo = new THREE.OctahedronGeometry(0.024, 0);
    const sparkMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0xf9e79f),
      metalness: 0.92,
      roughness: 0.16,
      emissive: new THREE.Color(0x6e4e08),
      emissiveIntensity: 0.55,
    });
    disposables.push(sparkGeo, sparkMat);
    const sparks = new THREE.InstancedMesh(sparkGeo, sparkMat, sparkCount);
    sparks.frustumCulled = false;

    const sparkSeeds = Array.from({ length: sparkCount }, (_, i) => ({
      angle: (i / sparkCount) * Math.PI * 2,
      radius: 1.85 + (i % 4) * 0.22,
      zSpread: ((i % 5) - 2) * 0.24,
      speed: 0.35 + (i % 3) * 0.12,
      scale: 0.55 + (i % 4) * 0.22,
    }));
    const dummy = new THREE.Object3D();
    for (let i = 0; i < sparkCount; i++) {
      const s = sparkSeeds[i];
      dummy.position.set(Math.cos(s.angle) * s.radius, Math.sin(s.angle) * s.radius, s.zSpread);
      dummy.scale.setScalar(s.scale);
      dummy.updateMatrix();
      sparks.setMatrixAt(i, dummy.matrix);
    }
    sparks.instanceMatrix.needsUpdate = true;
    sparks.computeBoundingSphere();
    scene.add(sparks);

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }

    // Entrance state: starts slightly rotated & zoomed back, damps smoothly into proud 3D stance
    let currentRotY = reducedMotion ? 0.14 : -0.78;
    let currentRotX = reducedMotion ? 0.06 : 0.2;
    let currentScale = reducedMotion ? 1 : 0.78;
    let targetTiltX = 0.06;
    let targetTiltY = 0.16;

    const onPointerMove = (e: PointerEvent) => {
      const nx = (e.clientX / Math.max(1, window.innerWidth)) * 2 - 1;
      const ny = (e.clientY / Math.max(1, window.innerHeight)) * 2 - 1;
      targetTiltY = nx * 0.32;
      targetTiltX = ny * 0.18;
    };
    window.addEventListener('pointermove', onPointerMove);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      setWebglFailed(true);
    };
    const canvas = renderer.domElement;
    canvas.addEventListener('webglcontextlost', onContextLost);

    const onResize = () => {
      if (!container) return;
      const w = Math.max(120, container.clientWidth);
      const h = Math.max(120, container.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
      renderer.render(scene, camera);
    };
    window.addEventListener('resize', onResize);
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
    resizeObserver?.observe(container);

    const startTimeMs = performance.now();
    let lastTimeMs = startTimeMs;
    let frameId = 0;
    let disposed = false;

    function afterDraw(cb: () => void) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        if (disposed) return;
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 50);
        }
      };
      frameId = window.setTimeout(poll, 5);
    }

    function tick() {
      if (disposed) return;
      const nowMs = performance.now();
      const delta = Math.min((nowMs - lastTimeMs) / 1000, 0.25);
      const elapsed = (nowMs - startTimeMs) / 1000;
      lastTimeMs = nowMs;

      const swayY = reducedMotion ? 0.14 : Math.sin(elapsed * 1.45) * 0.22 + targetTiltY * 0.48;
      const swayX = reducedMotion ? 0.06 : Math.cos(elapsed * 1.1) * 0.07 + targetTiltX * 0.45;

      currentRotY = THREE.MathUtils.damp(currentRotY, swayY, 6.2, delta);
      currentRotX = THREE.MathUtils.damp(currentRotX, swayX, 6.2, delta);
      currentScale = THREE.MathUtils.damp(currentScale, 1.0, 6.5, delta);

      medallionGroup.rotation.y = currentRotY;
      medallionGroup.rotation.x = currentRotX;
      medallionGroup.scale.setScalar(currentScale);
      medallionGroup.position.y = reducedMotion ? 0 : Math.sin(elapsed * 1.8) * 0.04;

      haloRing.rotation.z += delta * 0.42;
      sweepLight.position.x = Math.sin(elapsed * 1.65) * 3.1;
      sweepLight.position.y = Math.cos(elapsed * 1.2) * 1.5;

      for (let i = 0; i < sparkCount; i++) {
        const s = sparkSeeds[i];
        const a = s.angle + elapsed * s.speed;
        dummy.position.set(Math.cos(a) * s.radius, Math.sin(a) * s.radius, s.zSpread);
        dummy.rotation.set(elapsed + i, elapsed * 0.8, 0);
        dummy.scale.setScalar(s.scale);
        dummy.updateMatrix();
        sparks.setMatrixAt(i, dummy.matrix);
      }
      sparks.instanceMatrix.needsUpdate = true;

      renderer.render(scene, camera);
      if (!holdStartedRef.current) {
        startHoldTimer();
      }

      if (isSoftwareGl) {
        afterDraw(tick);
      } else {
        frameId = requestAnimationFrame(tick);
      }
    }

    tick();

    return () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      window.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      window.removeEventListener('resize', onResize);
      resizeObserver?.disconnect();
      for (const d of disposables) {
        d.dispose();
      }
      renderer.dispose();
      if (canvas.parentNode === container) {
        container.removeChild(canvas);
      }
    };
  }, [reducedMotion, startHoldTimer]);

  return (
    <div
      data-testid="aurum-launch-splash"
      role="dialog"
      aria-modal="false"
      aria-label={language === 'fa' ? 'معرفی سه‌بعدی لوگوی Aurum AI' : 'Aurum AI 3D Brand Intro'}
      onClick={triggerExit}
      className={`fixed inset-0 z-50 flex flex-col items-center justify-center bg-[#060608] transition-opacity duration-400 select-none ${
        exiting ? 'opacity-0 pointer-events-none' : 'opacity-100'
      }`}
    >
      <div className="w-full max-w-[380px] sm:max-w-[440px] px-6 flex flex-col items-center">
        <div className="relative w-full h-[260px] sm:h-[320px] flex items-center justify-center">
          {webglFailed ? (
            <img
              src="/aurum-logo.png"
              alt="Aurum AI 3D Logo"
              referrerPolicy="no-referrer"
              className="w-48 h-48 rounded-2xl object-contain"
            />
          ) : (
            <div
              ref={mountRef}
              data-testid="aurum-launch-logo-canvas"
              className="w-full h-full"
              aria-label="Aurum AI 3D Octagonal Emblem"
            />
          )}
        </div>

        <div className="text-center space-y-2 mt-1">
          <h2 className="text-3xl sm:text-4xl font-bold tracking-tight aurum-gold-gradient-text font-display-serif">
            Aurum AI
          </h2>
          <p className="text-xs sm:text-sm text-[#9A9891]">
            {language === 'fa'
              ? 'هوش مصنوعی تحلیل چندتایم‌فریمی طلا (XAUUSD)'
              : 'Multi-Timeframe XAUUSD AI Intelligence'}
          </p>
        </div>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            triggerExit();
          }}
          className="mt-6 px-5 py-2 rounded-lg border border-[#D4AF37]/35 bg-[#121318] text-xs font-medium text-[#F3E5AB] hover:bg-[#D4AF37]/15 transition-colors whitespace-nowrap"
        >
          {language === 'fa' ? 'ورود به پلتفرم' : 'Enter Platform'}
        </button>
      </div>
    </div>
  );
}
