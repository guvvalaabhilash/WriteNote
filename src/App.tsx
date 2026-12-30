import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BottomSetupPanel } from './components/BottomSetupPanel.tsx';
import { DiagnosticsBanner } from './components/DiagnosticsBanner.tsx';
import { LeftMenu } from './components/LeftMenu.tsx';
import { RightGestureGuide } from './components/RightGestureGuide.tsx';
import { StageCanvas, type StageCanvasHandle } from './components/StageCanvas.tsx';
import { TopToolbar } from './components/TopToolbar.tsx';
import {
  COLOR_MAP,
  COLOR_ORDER,
  PEN_MAP,
  PEN_ORDER,
  PRACTICE_ORDER,
  THRESHOLDS,
} from './constants.ts';
import { useCamera } from './hooks/useCamera.ts';
import { type TrackingFrameResult, useMediaPipe } from './hooks/useMediaPipe.ts';
import { useRecorder } from './hooks/useRecorder.ts';
import { useVoice } from './hooks/useVoice.ts';
import type {
  BoardMode,
  ColorKey,
  GestureEventLog,
  GestureId,
  PenType,
  SensorKey,
  SetupStep,
  Stroke,
} from './types.ts';
import { exportCanvasAsPng, exportSessionJson } from './utils/exportSession.ts';
import { GestureStabilizer } from './utils/gestures.ts';
import { OneEuroFilter2D, pointDistance } from './utils/smoothing.ts';

const STEP_ORDER: SetupStep[] = ['camera', 'sensors', 'practice', 'session'];
const DWELL_RADIUS = 22;
const DWELL_CIRCUMFERENCE = 2 * Math.PI * DWELL_RADIUS;

export function App() {
  const [step, setStep] = useState<SetupStep>('camera');
  const [menuOpen, setMenuOpen] = useState(true);
  const [paused, setPaused] = useState(false);
  const [boardMode, setBoardMode] = useState<BoardMode>('camera');
  const [selectedPen, setSelectedPen] = useState<PenType | null>(null);
  const [selectedColor, setSelectedColor] = useState<ColorKey>('blue');
  // Sensor-first default: mouse drawing is OFF unless the user explicitly enables backup
  const [mouseBackupEnabled, setMouseBackupEnabled] = useState(false);
  const [selectedSensors, setSelectedSensors] = useState<Record<SensorKey, boolean>>({
    hand: true,
    pose: false,
    face: false,
    voice: false,
  });
  const [practicedGestures, setPracticedGestures] = useState<Set<GestureId>>(() => new Set());
  const [practiceSkipped, setPracticeSkipped] = useState(false);
  const [fistHoldProgress, setFistHoldProgress] = useState(0);
  const [toast, setToast] = useState<{ message: string; canUndo?: boolean } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const [history, setHistory] = useState<{ past: Stroke[][]; present: Stroke[]; future: Stroke[][] }>({
    past: [],
    present: [],
    future: [],
  });

  const stageRef = useRef<StageCanvasHandle | null>(null);
  const sessionStartedAtRef = useRef(Date.now());
  const gestureLogRef = useRef<GestureEventLog[]>([]);
  const stabilizerRef = useRef(new GestureStabilizer());
  const handFilterRef = useRef(new OneEuroFilter2D(2.1, 0.32, 1.0));
  const activeHandStrokeRef = useRef<Stroke | null>(null);
  const lastFistPushRef = useRef(0);
  const autoStartedRef = useRef(false);
  const autoLoadedHandRef = useRef(false);
  const userStoppedCameraRef = useRef(false);
  const dwellRef = useRef<{ target: HTMLElement | null; startedAt: number; fired: boolean }>({
    target: null,
    startedAt: 0,
    fired: false,
  });
  const dwellCursorRef = useRef<HTMLDivElement | null>(null);
  const dwellArcRef = useRef<SVGCircleElement | null>(null);
  const dwellLabelRef = useRef<HTMLSpanElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const { videoRef, cameraState, resolution, startCamera, stopCamera } = useCamera();

  const showToast = useCallback((message: string, canUndo = false, ms = 3200) => {
    setToast({ message, canUndo });
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), ms);
  }, []);

  const commitStroke = useCallback((stroke: Stroke) => {
    setHistory((h) => ({
      past: [...h.past.slice(-60), h.present],
      present: [...h.present, stroke],
      future: [],
    }));
  }, []);

  const undo = useCallback(() => {
    setHistory((h) => {
      if (h.past.length === 0) return h;
      const previous = h.past[h.past.length - 1];
      return {
        past: h.past.slice(0, -1),
        present: previous,
        future: [h.present, ...h.future.slice(0, 60)],
      };
    });
  }, []);

  const redo = useCallback(() => {
    setHistory((h) => {
      if (h.future.length === 0) return h;
      const next = h.future[0];
      return {
        past: [...h.past, h.present],
        present: next,
        future: h.future.slice(1),
      };
    });
  }, []);

  const clearBoard = useCallback(() => {
    activeHandStrokeRef.current = null;
    stageRef.current?.clearActiveStroke();
    setHistory((h) => {
      if (h.present.length === 0) return h;
      return {
        past: [...h.past.slice(-60), h.present],
        present: [],
        future: [],
      };
    });
    showToast('Board cleared.', true, 5000);
  }, [showToast]);

  const cyclePen = useCallback(() => {
    setSelectedPen((curr) => {
      if (!curr) {
        showToast('Pen: Marker');
        return 'marker';
      }
      const idx = PEN_ORDER.indexOf(curr);
      const next = PEN_ORDER[(idx + 1) % PEN_ORDER.length];
      showToast(`Pen: ${PEN_MAP[next].label}`);
      return next;
    });
  }, [showToast]);

  const cycleColor = useCallback(() => {
    setSelectedPen((curr) => (!curr || curr === 'eraser' ? 'marker' : curr));
    setSelectedColor((curr) => {
      const idx = COLOR_ORDER.indexOf(curr);
      const next = COLOR_ORDER[(idx + 1) % COLOR_ORDER.length];
      showToast(`Colour: ${COLOR_MAP[next].label}`);
      return next;
    });
  }, [showToast]);

  const recordPractice = useCallback((gesture: GestureId) => {
    setPracticedGestures((prev) => {
      if (prev.has(gesture)) return prev;
      const next = new Set(prev);
      next.add(gesture);
      return next;
    });
  }, []);

  const sessionUnlocked = useMemo(
    () => PRACTICE_ORDER.every((g) => practicedGestures.has(g)) || practiceSkipped,
    [practiceSkipped, practicedGestures],
  );

  const armSession = useCallback(() => {
    setStep('session');
    setPaused(false);
    // Default to crisp Pen (4.5px) for clearest handwriting; switch to Marker/Highlighter anytime
    setSelectedPen((curr) => curr ?? 'pen');
    showToast('Air writing LIVE with Pen! Point index finger alone to write.');
  }, [showToast]);

  const goNextStep = useCallback(() => {
    setStep((curr) => {
      const idx = STEP_ORDER.indexOf(curr);
      if (curr === 'practice') {
        if (!sessionUnlocked) {
          showToast('Complete practice gestures or say/click Skip Practice.');
          return curr;
        }
        setSelectedPen((p) => p ?? 'pen');
        setPaused(false);
        showToast('Air writing LIVE with Pen! Point index finger alone to write.');
      }
      return STEP_ORDER[Math.min(STEP_ORDER.length - 1, idx + 1)];
    });
  }, [sessionUnlocked, showToast]);

  const goPrevStep = useCallback(() => {
    setStep((curr) => {
      const idx = STEP_ORDER.indexOf(curr);
      return STEP_ORDER[Math.max(0, idx - 1)];
    });
  }, []);

  const handleSavePng = useCallback(() => {
    const size = stageRef.current?.getCanvasSize() ?? { width: 960, height: 540 };
    exportCanvasAsPng(size.width, size.height, boardMode, videoRef.current, history.present);
    showToast('Saved snapshot as PNG.');
  }, [boardMode, history.present, showToast, videoRef]);

  const handleToggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }, []);

  // Hands-free Voice Command Handler (only active when Voice sensor is enabled!)
  const voiceActionRef = useRef<(phrase: string) => void>(() => {});
  const { voiceState, voiceLevel, lastTranscript, startVoice, stopVoice } = useVoice({
    onCommand: (phrase) => voiceActionRef.current(phrase),
  });

  const ensureMicForRecording = useCallback(async (): Promise<MediaStream | null> => {
    return await startVoice(selectedSensors.voice);
  }, [selectedSensors.voice, startVoice]);

  const { isRecording, durationSec, recorderError, toggleRecording } = useRecorder({
    getCompositeCanvas: () => stageRef.current?.getCompositeCanvas() ?? null,
    ensureMicStream: ensureMicForRecording,
  });

  useEffect(() => {
    voiceActionRef.current = (phrase: string) => {
      if (phrase.includes('marker')) {
        setSelectedPen('marker');
        showToast('Voice: Marker');
      } else if (phrase.includes('highlighter') || phrase.includes('highlight')) {
        setSelectedPen('highlighter');
        showToast('Voice: Highlighter');
      } else if (phrase.includes('eraser') || phrase.includes('erase')) {
        setSelectedPen('eraser');
        showToast('Voice: Eraser');
      } else if (phrase.includes('pen')) {
        setSelectedPen('pen');
        showToast('Voice: Pen');
      } else if (phrase.includes('red')) {
        setSelectedPen((c) => (c && c !== 'eraser' ? c : 'marker'));
        setSelectedColor('red');
        showToast('Voice: Red');
      } else if (phrase.includes('blue')) {
        setSelectedPen((c) => (c && c !== 'eraser' ? c : 'marker'));
        setSelectedColor('blue');
        showToast('Voice: Blue');
      } else if (phrase.includes('green')) {
        setSelectedPen((c) => (c && c !== 'eraser' ? c : 'marker'));
        setSelectedColor('green');
        showToast('Voice: Green');
      } else if (phrase.includes('yellow')) {
        setSelectedPen((c) => (c && c !== 'eraser' ? c : 'marker'));
        setSelectedColor('yellow');
        showToast('Voice: Yellow');
      } else if (phrase.includes('undo')) {
        undo();
        showToast('Voice: Undo');
      } else if (phrase.includes('redo')) {
        redo();
        showToast('Voice: Redo');
      } else if (phrase.includes('clear')) {
        clearBoard();
      } else if (phrase.includes('pause')) {
        setPaused(true);
        showToast('Voice: Paused');
      } else if (phrase.includes('resume') || phrase.includes('draw')) {
        setPaused(false);
        showToast('Voice: Resumed');
      } else if (phrase.includes('menu')) {
        setMenuOpen((o) => !o);
      } else if (phrase.includes('dark board')) {
        setBoardMode('blank-dark');
      } else if (phrase.includes('light board')) {
        setBoardMode('blank-light');
      } else if (phrase.includes('camera')) {
        setBoardMode('camera');
      } else if (phrase.includes('save')) {
        handleSavePng();
      } else if (phrase.includes('record') || phrase.includes('stop recording')) {
        toggleRecording();
      } else if (phrase.includes('skip')) {
        setPracticeSkipped(true);
        armSession();
      } else if (phrase.includes('start') || phrase.includes('next')) {
        goNextStep();
      } else if (phrase.includes('back')) {
        goPrevStep();
      }
    };
  }, [armSession, clearBoard, goNextStep, goPrevStep, handleSavePng, redo, showToast, toggleRecording, undo]);

  const logGestureEvent = useCallback(
    (gesture: GestureId, confidence: number, source: 'gesture' | 'keyboard' | 'mouse') => {
      gestureLogRef.current.push({
        gesture,
        timestamp: Date.now(),
        confidence: Number(confidence.toFixed(3)),
        source,
      });
      if (gestureLogRef.current.length > 500) gestureLogRef.current.shift();
      recordPractice(gesture);
    },
    [recordPractice],
  );

  const executeGestureAction = useCallback(
    (gesture: GestureId, confidence: number, source: 'gesture' | 'keyboard' | 'mouse') => {
      logGestureEvent(gesture, confidence, source);
      switch (gesture) {
        case 'open_palm':
          setMenuOpen((o) => !o);
          setPaused((p) => {
            showToast(!p ? 'Paused · Menu toggled' : 'Resumed · Menu toggled');
            return !p;
          });
          break;
        case 'two_fingers':
          cyclePen();
          break;
        case 'pinch':
          cycleColor();
          break;
        case 'fist':
          clearBoard();
          break;
        case 'thumbs_up':
          goNextStep();
          break;
        case 'thumbs_down':
          goPrevStep();
          break;
        case 'index_up':
          break;
      }
    },
    [clearBoard, cycleColor, cyclePen, goNextStep, goPrevStep, logGestureEvent, showToast],
  );

  const liveStateRef = useRef({
    selectedPen,
    selectedColor,
    paused,
    executeGestureAction,
    commitStroke,
    recordPractice,
  });
  liveStateRef.current = {
    selectedPen,
    selectedColor,
    paused,
    executeGestureAction,
    commitStroke,
    recordPractice,
  };

  const finishActiveHandStroke = useCallback(() => {
    const stroke = activeHandStrokeRef.current;
    activeHandStrokeRef.current = null;
    stageRef.current?.updateActiveStroke(null);
    if (!stroke || stroke.points.length === 0) return;
    // Ignore accidental 1-frame noise specks; keep intentional dots (held >= 120ms) and lines
    const durationMs = stroke.endedAt - stroke.startedAt;
    if (stroke.points.length >= 2 || durationMs >= 120) {
      liveStateRef.current.commitStroke(stroke);
    }
  }, []);

  const hideDwellCursor = useCallback(() => {
    const el = dwellCursorRef.current;
    if (el && el.classList.contains('visible')) {
      el.classList.remove('visible');
    }
  }, []);

  const updateDwellCursorDom = useCallback((x: number, y: number, progress: number, label: string) => {
    const el = dwellCursorRef.current;
    if (!el) return;
    el.classList.add('visible');
    el.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
    if (dwellArcRef.current) {
      dwellArcRef.current.style.strokeDashoffset = String(DWELL_CIRCUMFERENCE * (1 - progress));
    }
    if (dwellLabelRef.current && dwellLabelRef.current.textContent !== label) {
      dwellLabelRef.current.textContent = label;
    }
  }, []);

  // ZERO React re-render hot path for air tracking & fast drawing
  const handleTrackingFrame = useCallback(
    (frame: TrackingFrameResult) => {
      const { hand, poseLandmarks, faceLandmarks, timestampMs } = frame;
      const confidence = hand?.gestureConfidence ?? 0;
      const trackingValid = Boolean(hand && confidence >= THRESHOLDS.minDrawConfidence);

      const stab = stabilizerRef.current.update(
        hand?.detectedGesture ?? null,
        timestampMs,
        trackingValid,
      );

      // Push fist hold progress sparingly (only when changed by >=4% or reset)
      if (Math.abs(lastFistPushRef.current - stab.fistHoldProgress) >= 0.04 || (stab.fistHoldProgress === 0 && lastFistPushRef.current > 0)) {
        lastFistPushRef.current = stab.fistHoldProgress;
        setFistHoldProgress(stab.fistHoldProgress);
      }

      if (stab.triggeredGesture) {
        liveStateRef.current.executeGestureAction(stab.triggeredGesture, confidence, 'gesture');
      }

      if (stab.stableGesture === 'index_up' && trackingValid) {
        liveStateRef.current.recordPractice('index_up');
      }

      // Comfortable reach-margin mapping so top/side buttons are effortless to hover in mid-air
      let dwellProgress = 0;
      let dwellTargetLabel: string | undefined;
      let hoveringButton = false;

      if (hand?.indexTip && stab.stableGesture === 'index_up' && trackingValid) {
        const normX = Math.max(
          0,
          Math.min(1, (hand.indexTip.x - THRESHOLDS.reachMarginX) / (1 - 2 * THRESHOLDS.reachMarginX)),
        );
        const normY = Math.max(
          0,
          Math.min(1, (hand.indexTip.y - THRESHOLDS.reachMarginY) / (1 - 2 * THRESHOLDS.reachMarginY)),
        );
        const vx = Math.max(2, Math.min(window.innerWidth - 2, normX * window.innerWidth));
        const vy = Math.max(2, Math.min(window.innerHeight - 2, normY * window.innerHeight));
        const el = document.elementFromPoint(vx, vy);
        const dwellBtn = el?.closest?.('[data-dwell="true"]') as HTMLButtonElement | null;

        if (dwellBtn && !dwellBtn.disabled) {
          hoveringButton = true;
          const label = dwellBtn.dataset.dwellLabel ?? dwellBtn.textContent?.trim() ?? 'Select';
          dwellTargetLabel = label;

          if (dwellRef.current.target !== dwellBtn) {
            dwellRef.current = { target: dwellBtn, startedAt: timestampMs, fired: false };
          }
          const elapsed = timestampMs - dwellRef.current.startedAt;
          dwellProgress = Math.min(1, elapsed / THRESHOLDS.dwellSelectMs);
          updateDwellCursorDom(vx, vy, dwellProgress, label);

          if (elapsed >= THRESHOLDS.dwellSelectMs && !dwellRef.current.fired) {
            dwellRef.current.fired = true;
            dwellBtn.click();
            showToast(`Air selected: ${label}`);
          }
        } else {
          dwellRef.current = { target: null, startedAt: 0, fired: false };
          hideDwellCursor();
        }
      } else {
        dwellRef.current = { target: null, startedAt: 0, fired: false };
        hideDwellCursor();
      }

      // Fast, CRISP air drawing:
      // - ZERO grace window so lowering your finger IMMEDIATELY lifts the pen (no scribbles!)
      // - Jump-break guard splits strokes automatically if your hand jumps quickly between letters
      const { selectedPen: penId, selectedColor: colorId, paused: isPaused } = liveStateRef.current;
      const shouldDraw =
        Boolean(hand?.indexTip) &&
        stab.stableGesture === 'index_up' &&
        trackingValid &&
        !isPaused &&
        !hoveringButton &&
        penId !== null;

      if (shouldDraw && hand?.indexTip && penId) {
        // Check raw jump distance BEFORE smoothing so moving from letter A -> letter B
        // never draws a connecting slash across the board
        const existing = activeHandStrokeRef.current;
        if (existing && existing.points.length > 0) {
          const prevRaw = existing.points[existing.points.length - 1];
          if (pointDistance(prevRaw, hand.indexTip) > THRESHOLDS.maxPointJump) {
            finishActiveHandStroke();
            handFilterRef.current.reset();
          }
        }

        const filtered = handFilterRef.current.filter(
          hand.indexTip.x,
          hand.indexTip.y,
          timestampMs,
        );
        const clamped = {
          x: Math.max(0, Math.min(1, filtered.x)),
          y: Math.max(0, Math.min(1, filtered.y)),
        };

        if (!activeHandStrokeRef.current) {
          const penCfg = PEN_MAP[penId];
          const colorCfg = COLOR_MAP[colorId];
          const now = Date.now();
          handFilterRef.current.reset();
          const seeded = handFilterRef.current.filter(
            hand.indexTip.x,
            hand.indexTip.y,
            timestampMs,
          );
          const startPt = {
            x: Math.max(0, Math.min(1, seeded.x)),
            y: Math.max(0, Math.min(1, seeded.y)),
          };
          activeHandStrokeRef.current = {
            id: `stk-${now}-${Math.random().toString(36).slice(2, 7)}`,
            pen: penId,
            color: colorId,
            hex: colorCfg.hex,
            size: penCfg.size,
            opacity: penCfg.opacity,
            points: [{ x: startPt.x, y: startPt.y, t: now, confidence }],
            startedAt: now,
            endedAt: now,
          };
        } else {
          const pts = activeHandStrokeRef.current.points;
          const prev = pts[pts.length - 1];
          if (!prev || pointDistance(prev, clamped) >= THRESHOLDS.minPointDelta) {
            const now = Date.now();
            pts.push({ x: clamped.x, y: clamped.y, t: now, confidence });
            activeHandStrokeRef.current.endedAt = now;
          }
        }

        stageRef.current?.updateActiveStroke(activeHandStrokeRef.current);
      } else {
        if (activeHandStrokeRef.current) {
          finishActiveHandStroke();
        }
        handFilterRef.current.reset();
      }

      // Direct imperative HUD draw (zero DOM event allocation, zero React render!)
      stageRef.current?.pushHudFrame({
        hand,
        poseLandmarks,
        faceLandmarks,
        fistHoldProgress: stab.fistHoldProgress,
        dwellProgress,
        dwellTargetLabel,
        isDrawingWithHand: shouldDraw,
        trackingLow: !trackingValid,
      });
    },
    [finishActiveHandStroke, hideDwellCursor, showToast, updateDwellCursorDom],
  );

  const { sensorStates, telemetry, telemetryRef, loadSelectedSensors } = useMediaPipe({
    videoRef,
    cameraReady: cameraState.status === 'ready',
    selectedSensors,
    enabled: cameraState.status === 'ready',
    onFrame: handleTrackingFrame,
  });

  const handleStopCamera = useCallback(() => {
    userStoppedCameraRef.current = true;
    finishActiveHandStroke();
    stabilizerRef.current.reset();
    handFilterRef.current.reset();
    hideDwellCursor();
    setFistHoldProgress(0);
    lastFistPushRef.current = 0;
    stageRef.current?.clearHud();
    stopCamera();
    showToast('Camera turned off.');
  }, [finishActiveHandStroke, hideDwellCursor, showToast, stopCamera]);

  const handleAllowCamera = useCallback(async () => {
    userStoppedCameraRef.current = false;
    const ok = await startCamera();
    if (ok) {
      sessionStartedAtRef.current = Date.now();
      showToast('Camera active — Hand sensor ready.');
    }
  }, [showToast, startCamera]);

  const handleToggleCamera = useCallback(() => {
    if (cameraState.status === 'ready' || cameraState.status === 'loading') {
      handleStopCamera();
    } else {
      void handleAllowCamera();
    }
  }, [cameraState.status, handleAllowCamera, handleStopCamera]);

  // Auto-start camera once on mount unless the user stopped it
  useEffect(() => {
    if (autoStartedRef.current || userStoppedCameraRef.current) return;
    autoStartedRef.current = true;
    void startCamera();
    return () => { autoStartedRef.current = false; };
  }, [startCamera]);

  // Auto-load required Hand sensor immediately once camera is ready
  useEffect(() => {
    if (cameraState.status === 'ready' && !autoLoadedHandRef.current) {
      autoLoadedHandRef.current = true;
      void loadSelectedSensors();
    }
  }, [cameraState.status, loadSelectedSensors]);

  const handleLoadSensors = useCallback(async () => {
    if (selectedSensors.voice) {
      await startVoice(true);
    } else {
      stopVoice();
    }
    await loadSelectedSensors();
    showToast('Selected sensors loaded & live!');
  }, [loadSelectedSensors, selectedSensors.voice, showToast, startVoice, stopVoice]);

  const handleToggleSensor = useCallback(
    (key: SensorKey) => {
      if (key === 'hand') return;
      setSelectedSensors((prev) => {
        const nextVal = !prev[key];
        if (key === 'voice' && !nextVal) {
          stopVoice();
        }
        return { ...prev, [key]: nextVal };
      });
    },
    [stopVoice],
  );

  const handleExportJson = useCallback(() => {
    const size = stageRef.current?.getCanvasSize() ?? { width: 960, height: 540 };
    const sensorsUsed = (Object.keys(selectedSensors) as SensorKey[]).filter(
      (k) => selectedSensors[k],
    );
    exportSessionJson({
      width: size.width,
      height: size.height,
      boardMode,
      sensorsUsed,
      strokes: history.present,
      gestureEvents: gestureLogRef.current,
      telemetry: telemetryRef.current,
      startedAt: sessionStartedAtRef.current,
    });
    showToast('Exported session JSON — run python/export_enhancer.py on it!');
  }, [boardMode, history.present, selectedSensors, showToast, telemetryRef]);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  useEffect(() => {
    if (recorderError) showToast(`Recording error: ${recorderError}`, false, 5000);
  }, [recorderError, showToast]);

  // Keyboard backup stays available anytime without interfering with air sensors
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      const key = e.key.toLowerCase();

      if ((e.ctrlKey || e.metaKey) && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && key === 'y') {
        e.preventDefault();
        redo();
        return;
      }
      if (e.shiftKey && key === 'r') {
        setSelectedPen((curr) => (curr && curr !== 'eraser' ? curr : 'marker'));
        setSelectedColor('red');
        return;
      }
      if (e.shiftKey && key === 'b') {
        setSelectedPen((curr) => (curr && curr !== 'eraser' ? curr : 'marker'));
        setSelectedColor('blue');
        return;
      }
      if (e.shiftKey && key === 'g') {
        setSelectedPen((curr) => (curr && curr !== 'eraser' ? curr : 'marker'));
        setSelectedColor('green');
        return;
      }
      if (e.shiftKey && key === 'y') {
        setSelectedPen((curr) => (curr && curr !== 'eraser' ? curr : 'marker'));
        setSelectedColor('yellow');
        return;
      }

      switch (key) {
        case '1':
          setSelectedPen('marker');
          break;
        case '2':
          setSelectedPen('pen');
          break;
        case '3':
          setSelectedPen('highlighter');
          break;
        case '4':
          setSelectedPen('eraser');
          break;
        case 'm':
          executeGestureAction('open_palm', 1, 'keyboard');
          break;
        case 'p':
          executeGestureAction('two_fingers', 1, 'keyboard');
          break;
        case 'c':
          executeGestureAction('pinch', 1, 'keyboard');
          break;
        case 'x':
          executeGestureAction('fist', 1, 'keyboard');
          break;
        case 'enter':
        case 'arrowright':
          executeGestureAction('thumbs_up', 1, 'keyboard');
          break;
        case 'backspace':
        case 'arrowleft':
          e.preventDefault();
          executeGestureAction('thumbs_down', 1, 'keyboard');
          break;
        case 'b':
          setBoardMode((curr) =>
            curr === 'camera' ? 'blank-dark' : curr === 'blank-dark' ? 'blank-light' : 'camera',
          );
          break;
        case 'f':
          handleToggleFullscreen();
          break;
        case 'r':
          toggleRecording();
          break;
        case 's':
          handleSavePng();
          break;
        case 'v':
          handleToggleCamera();
          break;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [executeGestureAction, handleSavePng, handleToggleCamera, handleToggleFullscreen, redo, toggleRecording, undo]);

  const diagnosticsItems = [
    { sensor: 'Camera', state: cameraState, onRetry: handleAllowCamera },
    { sensor: 'Hand Tracker', state: sensorStates.hand, onRetry: handleLoadSensors },
    { sensor: 'Pose Landmarker', state: sensorStates.pose, onRetry: handleLoadSensors },
    { sensor: 'Face Landmarker', state: sensorStates.face, onRetry: handleLoadSensors },
    { sensor: 'Voice Microphone', state: voiceState, onRetry: () => void startVoice(true) },
  ];

  const activePenLabel = selectedPen ? PEN_MAP[selectedPen].label : 'None selected';

  return (
    <div className="studio-shell">
      <TopToolbar
        selectedPen={selectedPen}
        onSelectPen={(pen) => {
          setSelectedPen(pen);
          showToast(`Pen: ${PEN_MAP[pen].label}`);
        }}
        selectedColor={selectedColor}
        onSelectColor={(color) => {
          setSelectedColor(color);
          showToast(`Colour: ${COLOR_MAP[color].label}`);
        }}
        fps={telemetry.fps}
        confidence={telemetry.handConfidence}
        cameraReady={cameraState.status === 'ready'}
        cameraLoading={cameraState.status === 'loading'}
        handReady={sensorStates.hand.status === 'ready'}
        paused={paused}
        isRecording={isRecording}
        mouseBackupEnabled={mouseBackupEnabled}
        onToggleMouseBackup={() => {
          setMouseBackupEnabled((v) => {
            showToast(!v ? 'Mouse backup enabled.' : 'Sensor-Only Air Mode enabled.');
            return !v;
          });
        }}
        onToggleCamera={handleToggleCamera}
      />

      <DiagnosticsBanner items={diagnosticsItems} />

      <div className={`studio-workspace ${menuOpen ? 'menu-open' : 'menu-collapsed'}`}>
        <LeftMenu
          open={menuOpen}
          onToggleOpen={() => setMenuOpen((o) => !o)}
          paused={paused}
          onTogglePause={() => setPaused((p) => !p)}
          boardMode={boardMode}
          onChangeBoardMode={setBoardMode}
          cameraActive={cameraState.status === 'ready' || cameraState.status === 'loading'}
          onToggleCamera={handleToggleCamera}
          canUndo={history.past.length > 0}
          canRedo={history.future.length > 0}
          onUndo={undo}
          onRedo={redo}
          onClearBoard={clearBoard}
          onSavePng={handleSavePng}
          onExportJson={handleExportJson}
          isRecording={isRecording}
          recordingSec={durationSec}
          onToggleRecord={toggleRecording}
          isFullscreen={isFullscreen}
          onToggleFullscreen={handleToggleFullscreen}
          onResetAll={() => {
            setStep('camera');
            setPaused(false);
          }}
        />

        <main className="stage-column">
          <StageCanvas
            ref={stageRef}
            videoRef={videoRef}
            boardMode={boardMode}
            cameraReady={cameraState.status === 'ready'}
            strokes={history.present}
            onCommitStroke={commitStroke}
            selectedPen={selectedPen}
            selectedColor={selectedColor}
            paused={paused}
            isRecording={isRecording}
            isTrackingLow={telemetry.isTrackingLow}
            handReady={sensorStates.hand.status === 'ready'}
            mouseBackupEnabled={mouseBackupEnabled}
            toast={toast}
            onUndo={undo}
            onDismissToast={() => setToast(null)}
            onAllowCamera={handleAllowCamera}
            onSwitchToDarkBoard={() => setBoardMode('blank-dark')}
            cameraLoading={cameraState.status === 'loading'}
          />
        </main>

        <RightGestureGuide
          activeGesture={telemetry.activeGesture}
          activeConfidence={telemetry.activeGestureScore}
          practicedGestures={practicedGestures}
          fistHoldProgress={fistHoldProgress}
          showPracticeBadges={step === 'practice' || practicedGestures.size > 0}
          onTriggerBackup={(gesture) => executeGestureAction(gesture, 1, 'mouse')}
        />
      </div>

      <BottomSetupPanel
        step={step}
        onChangeStep={setStep}
        cameraState={cameraState}
        cameraResolution={resolution}
        onAllowCamera={handleAllowCamera}
        onStopCamera={handleStopCamera}
        selectedSensors={selectedSensors}
        onToggleSensor={handleToggleSensor}
        sensorStates={sensorStates}
        voiceState={voiceState}
        onLoadSensors={handleLoadSensors}
        practicedGestures={practicedGestures}
        onResetPractice={() => {
          setPracticedGestures(new Set());
          setPracticeSkipped(false);
        }}
        onSkipPractice={() => {
          setPracticeSkipped(true);
          armSession();
        }}
        practiceSkipped={practiceSkipped}
        onStartSession={armSession}
        telemetry={telemetry}
        voiceLevel={voiceLevel}
        lastVoiceTranscript={lastTranscript}
        strokeCount={history.present.length}
        selectedPenLabel={activePenLabel}
      />

      {/* GPU-composited air-dwell cursor (updated directly via refs, ZERO React renders!) */}
      <div ref={dwellCursorRef} className="global-dwell-cursor" aria-hidden="true">
        <svg width="56" height="56" viewBox="0 0 56 56">
          <circle cx="28" cy="28" r={DWELL_RADIUS} className="dwell-track" />
          <circle
            ref={dwellArcRef}
            cx="28"
            cy="28"
            r={DWELL_RADIUS}
            className="dwell-arc"
            strokeDasharray={DWELL_CIRCUMFERENCE}
            strokeDashoffset={DWELL_CIRCUMFERENCE}
          />
        </svg>
        <span ref={dwellLabelRef} className="dwell-chip">Select</span>
      </div>
    </div>
  );
}
