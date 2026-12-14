/**
 * handTracker.js
 * MediaPipe Hands integration + Virtual Pen State Machine with:
 * - Finger state analysis (tip Y vs PIP Y for all fingers)
 * - Exponential Moving Average (EMA, alpha = 0.4) smoothing on landmark[8]
 * - 3-frame debounce/hysteresis on entering DRAW mode (prevents accidental dots/blobs)
 * - Safe immediate stroke break on PAUSE or hand loss
 * - Open-palm hold-to-trigger action with cooldown
 */

(function (global) {
  'use strict';

  const PEN_STATE = Object.freeze({
    NO_HAND: 'NO_HAND',
    PAUSE: 'PAUSE',
    DRAW: 'DRAW',
    PALM: 'PALM',
  });

  const EMA_ALPHA = 0.4;
  const DRAW_CONFIRM_FRAMES = 3; // ~50-70 ms debounce before committing to ink
  const PALM_HOLD_MS = 900;      // Hold open palm for ~0.9s to trigger clear/undo
  const PALM_COOLDOWN_MS = 1400; // Prevent repeated triggers while hand stays open

  class HandTracker {
  /**
   * @param {Object} options
   * @param {HTMLVideoElement} options.videoElement
   * @param {(payload: Object) => void} options.onFrame
   * @param {() => void} options.onPalmTrigger
   */
  constructor({ videoElement, onFrame, onPalmTrigger }) {
    this.videoElement = videoElement;
    this.onFrame = onFrame;
    this.onPalmTrigger = onPalmTrigger;

    this.hands = null;
    this.camera = null;
    this.isRunning = false;

    // Virtual Pen State Machine
    this.state = PEN_STATE.NO_HAND;
    this.drawConfirmCount = 0;
    this.smoothPoint = null; // Normalized { x, y } in mirrored canvas space (0..1)
    this.palmHoldStart = null;
    this.palmTriggeredInHold = false;
    this.lastPalmTriggerTime = 0;

    // FPS tracking
    this._frameCount = 0;
    this._lastFpsStamp = performance.now();
    this.fps = 0;
  }

  async start() {
    if (this.isRunning) return;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        'Браузер блокирует веб-камеру при открытии файла напрямую (file://). Запустите проект через start-server.bat (откроется http://localhost:8080) или используйте режим рисования мышью.'
      );
    }

    if (typeof window.Hands === 'undefined' || typeof window.Camera === 'undefined') {
      throw new Error('MediaPipe Hands не загрузился. Проверьте подключение к интернету.');
    }

    this.hands = new window.Hands({
      locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
    });

    this.hands.setOptions({
      maxNumHands: 1,
      modelComplexity: 1,
      minDetectionConfidence: 0.72,
      minTrackingConfidence: 0.68,
    });

    this.hands.onResults((results) => this._handleResults(results));

    this.camera = new window.Camera(this.videoElement, {
      onFrame: async () => {
        if (this.isRunning && this.hands) {
          await this.hands.send({ image: this.videoElement });
        }
      },
      width: 1280,
      height: 720,
    });

    await this.camera.start();
    this.isRunning = true;
  }

  stop() {
    this.isRunning = false;
    if (this.camera) {
      try {
        this.camera.stop();
      } catch (_) {
        // Ignore stop errors
      }
      this.camera = null;
    }
    if (this.videoElement && this.videoElement.srcObject) {
      const tracks = this.videoElement.srcObject.getTracks();
      tracks.forEach((t) => t.stop());
      this.videoElement.srcObject = null;
    }
    this._resetState();
  }

  _resetState() {
    this.state = PEN_STATE.NO_HAND;
    this.drawConfirmCount = 0;
    this.smoothPoint = null;
    this.palmHoldStart = null;
    this.palmTriggeredInHold = false;
  }

  /**
   * Analyze MediaPipe 21 hand landmarks to detect finger states.
   * Comparing fingertip Y against PIP joint Y (smaller Y = higher in frame).
   */
  _classifyGesture(lm) {
    const indexUp = lm[8].y < lm[6].y;
    const middleUp = lm[12].y < lm[10].y;
    const ringUp = lm[16].y < lm[14].y;
    const pinkyUp = lm[20].y < lm[18].y;

    const ringCurled = lm[16].y > lm[14].y;
    const pinkyCurled = lm[20].y > lm[18].y;
    const middleCurled = lm[12].y > lm[10].y;

    // Thumb extended: tip (4) further from pinky MCP (17) than IP joint (3)
    const thumbTipDist = Math.hypot(lm[4].x - lm[17].x, lm[4].y - lm[17].y);
    const thumbIpDist = Math.hypot(lm[3].x - lm[17].x, lm[3].y - lm[17].y);
    const thumbUp = thumbTipDist > thumbIpDist * 1.08;

    // All 5 fingers raised -> Open Palm (Clear / Undo)
    if (indexUp && middleUp && ringUp && pinkyUp && thumbUp) {
      return PEN_STATE.PALM;
    }

    // ONLY index finger raised (middle, ring, pinky curled) -> Pen Down (Draw)
    if (indexUp && middleCurled && ringCurled && pinkyCurled) {
      return PEN_STATE.DRAW;
    }

    // Index AND middle raised together ("V" / scissors), ring & pinky curled -> Pen Up (Pause / Hover)
    if (indexUp && middleUp && ringCurled && pinkyCurled) {
      return PEN_STATE.PAUSE;
    }

    // Any transitional/ambiguous hand pose safely defaults to PAUSE (never draws accidentally)
    return PEN_STATE.PAUSE;
  }

  _handleResults(results) {
    const now = performance.now();
    this._frameCount++;
    if (now - this._lastFpsStamp >= 500) {
      this.fps = Math.round((this._frameCount * 1000) / (now - this._lastFpsStamp));
      this._frameCount = 0;
      this._lastFpsStamp = now;
    }

    const landmarksList = results.multiHandLandmarks;

    // Protection against losing the hand in frame:
    // Immediately switch to NO_HAND / break current stroke & clear EMA seed.
    if (!landmarksList || landmarksList.length === 0) {
      const prevState = this.state;
      this._resetState();
      this.onFrame({
        image: results.image,
        landmarks: null,
        state: PEN_STATE.NO_HAND,
        prevState,
        point: null,
        strokeStarted: false,
        strokeEnded: prevState === PEN_STATE.DRAW,
        palmProgress: 0,
        fps: this.fps,
      });
      return;
    }

    const lm = landmarksList[0];
    const rawGesture = this._classifyGesture(lm);
    const prevState = this.state;

    // Mirror X coordinate so drawing matches mirrored webcam video
    const rawX = 1 - lm[8].x;
    const rawY = lm[8].y;

    let nextState = prevState;
    let strokeStarted = false;
    let strokeEnded = false;
    let palmProgress = 0;

    if (rawGesture === PEN_STATE.DRAW) {
      this.palmHoldStart = null;
      this.palmTriggeredInHold = false;

      if (prevState === PEN_STATE.DRAW) {
        nextState = PEN_STATE.DRAW;
      } else {
        // Hysteresis / Debounce: require 3 consecutive DRAW frames before starting a stroke
        this.drawConfirmCount += 1;
        if (this.drawConfirmCount >= DRAW_CONFIRM_FRAMES) {
          nextState = PEN_STATE.DRAW;
          strokeStarted = true;
          // Reset EMA to current fingertip position so new stroke never connects from old spot
          this.smoothPoint = { x: rawX, y: rawY };
        } else {
          nextState = PEN_STATE.PAUSE;
        }
      }
    } else if (rawGesture === PEN_STATE.PALM) {
      this.drawConfirmCount = 0;
      if (prevState === PEN_STATE.DRAW) {
        strokeEnded = true;
      }
      nextState = PEN_STATE.PALM;

      const sinceLastTrigger = now - this.lastPalmTriggerTime;
      if (!this.palmTriggeredInHold && sinceLastTrigger >= PALM_COOLDOWN_MS) {
        if (this.palmHoldStart === null) {
          this.palmHoldStart = now;
        }
        const elapsed = now - this.palmHoldStart;
        palmProgress = Math.min(1, elapsed / PALM_HOLD_MS);
        if (elapsed >= PALM_HOLD_MS) {
          this.palmTriggeredInHold = true;
          this.lastPalmTriggerTime = now;
          palmProgress = 1;
          if (typeof this.onPalmTrigger === 'function') {
            this.onPalmTrigger();
          }
        }
      }
    } else {
      // PAUSE ("V" gesture or transition)
      this.drawConfirmCount = 0;
      this.palmHoldStart = null;
      this.palmTriggeredInHold = false;
      if (prevState === PEN_STATE.DRAW) {
        strokeEnded = true;
      }
      nextState = PEN_STATE.PAUSE;
    }

    // Apply Exponential Moving Average (EMA, alpha = 0.4) to landmark[8]
    if (!this.smoothPoint || strokeStarted) {
      this.smoothPoint = { x: rawX, y: rawY };
    } else {
      this.smoothPoint = {
        x: EMA_ALPHA * rawX + (1 - EMA_ALPHA) * this.smoothPoint.x,
        y: EMA_ALPHA * rawY + (1 - EMA_ALPHA) * this.smoothPoint.y,
      };
    }

    this.state = nextState;

    this.onFrame({
      image: results.image,
      landmarks: lm,
      state: this.state,
      prevState,
      point: { x: this.smoothPoint.x, y: this.smoothPoint.y },
      strokeStarted,
      strokeEnded,
      palmProgress,
      fps: this.fps,
    });
  }
  }

  global.AirMath = global.AirMath || {};
  global.AirMath.PEN_STATE = PEN_STATE;
  global.AirMath.HandTracker = HandTracker;
})(window);
