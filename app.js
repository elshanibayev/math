/**
 * app.js
 * Main controller for Air Math Canvas:
 * - Dual-layer canvas management (bottom: mirrored video/blackboard, top: cached strokes + active cursor)
 * - Optimized requestAnimationFrame loop (offscreen stroke cache + dirty flag -> high FPS, no leaks)
 * - Stroke history (Undo / Clear), auto-recognize timer (2s), KaTeX rendering, clipboard copy, settings
 * - Optional mouse/touch fallback drawing
 */

(function (global) {
  'use strict';

  const {
    HandTracker,
    PEN_STATE,
    DEFAULT_MODELS,
    fetchAvailableGeminiModels,
    recognizeAndSolve,
    solveExpression,
  } = global.AirMath || {};

const STORAGE_KEY = 'air_math_canvas_settings_v1';
const AUTO_RECOGNIZE_DELAY_MS = 2000;

const DEFAULT_SETTINGS = {
  provider: 'gemini',
  apiKey: '',
  model: 'gemini-2.5-flash',
  palmAction: 'clear', // 'clear' | 'undo'
  penColor: '#38bdf8',
  penWidth: 6,
  boardMode: false, // true = pure dark blackboard, false = mirrored video
  videoOpacity: 65,
  autoRecognize: false,
  showSkeleton: false,
};

// MediaPipe hand connections for optional skeleton debug overlay
const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

class AirMathApp {
  constructor() {
    this.settings = this._loadSettings();

    // DOM Elements
    this.videoEl = document.getElementById('webcamVideo');
    this.videoCanvas = document.getElementById('videoCanvas');
    this.drawCanvas = document.getElementById('drawCanvas');
    this.videoCtx = this.videoCanvas.getContext('2d', { alpha: false });
    this.drawCtx = this.drawCanvas.getContext('2d');

    // Offscreen cache canvas for committed strokes (avoids re-stroking all history each frame)
    this.strokeCacheCanvas = document.createElement('canvas');
    this.strokeCacheCtx = this.strokeCacheCanvas.getContext('2d');
    this.strokeCacheDirty = true;

    // State
    this.strokes = [];
    this.currentStroke = null;
    this.latestVideoFrame = null;
    this.latestLandmarks = null;
    this.videoRect = { offsetX: 0, offsetY: 0, drawW: window.innerWidth, drawH: window.innerHeight };
    this.cursorPoint = null; // Canvas pixel coords { x, y }
    this.penState = PEN_STATE.NO_HAND;
    this.palmProgress = 0;
    this.isMouseDrawing = false;
    this.isRecognizing = false;
    this.lastResult = null;

    // Auto-recognize timer state
    this.autoDeadline = null;

    // UI elements
    this._bindDom();
    this._applySettingsToUI();
    this._bindEvents();
    this._resizeCanvases();

    // Hand tracker
    this.tracker = new HandTracker({
      videoElement: this.videoEl,
      onFrame: (frame) => this._onHandFrame(frame),
      onPalmTrigger: () => this._handlePalmAction(),
    });

    // Start single optimized rAF loop
    this._rafId = requestAnimationFrame((ts) => this._renderLoop(ts));
  }

  _bindDom() {
    this.ui = {
      cameraOverlay: document.getElementById('cameraOverlay'),
      overlayTitle: document.getElementById('overlayTitle'),
      overlayMessage: document.getElementById('overlayMessage'),
      startCameraBtn: document.getElementById('startCameraBtn'),
      useMouseModeBtn: document.getElementById('useMouseModeBtn'),
      fpsBadge: document.getElementById('fpsBadge'),
      gestureIndicator: document.getElementById('gestureIndicator'),
      gestureLabel: document.getElementById('gestureLabel'),
      holdBarWrap: document.getElementById('holdBarWrap'),
      holdBarFill: document.getElementById('holdBarFill'),
      apiStatusDot: document.getElementById('apiStatusDot'),
      toggleGuideBtn: document.getElementById('toggleGuideBtn'),
      hideGuideBtn: document.getElementById('hideGuideBtn'),
      gestureGuide: document.getElementById('gestureGuide'),
      palmActionHint: document.getElementById('palmActionHint'),

      // Dock
      recognizeBtn: document.getElementById('recognizeBtn'),
      autoCountdown: document.getElementById('autoCountdown'),
      undoBtn: document.getElementById('undoBtn'),
      clearBtn: document.getElementById('clearBtn'),
      boardModeBtn: document.getElementById('boardModeBtn'),
      boardModeIcon: document.getElementById('boardModeIcon'),
      boardModeLabel: document.getElementById('boardModeLabel'),
      videoOpacitySlider: document.getElementById('videoOpacitySlider'),
      videoOpacityValue: document.getElementById('videoOpacityValue'),
      autoRecognizeToggle: document.getElementById('autoRecognizeToggle'),

      // Result card
      resultCard: document.getElementById('resultCard'),
      resultSourceBadge: document.getElementById('resultSourceBadge'),
      closeResultBtn: document.getElementById('closeResultBtn'),
      resultLoading: document.getElementById('resultLoading'),
      loadingText: document.getElementById('loadingText'),
      resultError: document.getElementById('resultError'),
      resultBody: document.getElementById('resultBody'),
      katexFormula: document.getElementById('katexFormula'),
      verifiedBadge: document.getElementById('verifiedBadge'),
      answerDisplay: document.getElementById('answerDisplay'),
      stepsSection: document.getElementById('stepsSection'),
      stepsList: document.getElementById('stepsList'),
      copyLatexBtn: document.getElementById('copyLatexBtn'),
      copyAnswerBtn: document.getElementById('copyAnswerBtn'),
      fixInput: document.getElementById('fixInput'),
      fixBtn: document.getElementById('fixBtn'),

      // Settings modal
      openSettingsBtn: document.getElementById('openSettingsBtn'),
      settingsModal: document.getElementById('settingsModal'),
      closeSettingsBtn: document.getElementById('closeSettingsBtn'),
      providerSelect: document.getElementById('providerSelect'),
      apiKeySection: document.getElementById('apiKeySection'),
      apiKeyInput: document.getElementById('apiKeyInput'),
      toggleKeyVisibilityBtn: document.getElementById('toggleKeyVisibilityBtn'),
      modelInput: document.getElementById('modelInput'),
      modelSuggestions: document.getElementById('modelSuggestions'),
      fetchModelsBtn: document.getElementById('fetchModelsBtn'),
      palmActionSelect: document.getElementById('palmActionSelect'),
      penColorInput: document.getElementById('penColorInput'),
      penWidthSelect: document.getElementById('penWidthSelect'),
      showSkeletonToggle: document.getElementById('showSkeletonToggle'),
      saveSettingsBtn: document.getElementById('saveSettingsBtn'),
      resetSettingsBtn: document.getElementById('resetSettingsBtn'),

      toast: document.getElementById('toast'),
    };
  }

  _loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      return { ...DEFAULT_SETTINGS, ...saved };
    } catch (_) {
      return { ...DEFAULT_SETTINGS };
    }
  }

  _saveSettings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
    } catch (_) {
      // Ignore storage quota errors
    }
  }

  _applySettingsToUI() {
    const s = this.settings;
    this.ui.videoOpacitySlider.value = String(s.videoOpacity);
    this.ui.videoOpacityValue.textContent = `${s.videoOpacity}%`;
    this.ui.autoRecognizeToggle.checked = Boolean(s.autoRecognize);
    this._updateBoardModeButton();

    // Settings modal fields
    this.ui.providerSelect.value = s.provider;
    this.ui.apiKeyInput.value = s.apiKey;
    this.ui.modelInput.value = s.model;
    this.ui.palmActionSelect.value = s.palmAction;
    this.ui.penColorInput.value = s.penColor;
    this.ui.penWidthSelect.value = String(s.penWidth);
    this.ui.showSkeletonToggle.checked = Boolean(s.showSkeleton);

    this.ui.palmActionHint.textContent =
      s.palmAction === 'undo' ? 'Отменить последний штрих' : 'Очистить холст';

    this._syncProviderUI();
    this._updateApiStatusDot();
  }

  _syncProviderUI() {
    const provider = this.ui.providerSelect.value;
    const isLocal = provider === 'local';
    this.ui.apiKeySection.hidden = isLocal;
    this.ui.fetchModelsBtn.hidden = provider !== 'gemini';

    const suggestions = DEFAULT_MODELS[provider] || [];
    this._populateModelSuggestions(suggestions);

    // If switching provider and current model doesn't match provider prefix, suggest default
    const current = this.ui.modelInput.value.trim();
    if (provider === 'gemini' && (!current || current.startsWith('gpt'))) {
      this.ui.modelInput.value = DEFAULT_MODELS.gemini[0];
    } else if (provider === 'openai' && (!current || current.startsWith('gemini'))) {
      this.ui.modelInput.value = DEFAULT_MODELS.openai[0];
    }
  }

  _populateModelSuggestions(models) {
    this.ui.modelSuggestions.innerHTML = '';
    for (const m of models) {
      const opt = document.createElement('option');
      opt.value = m;
      this.ui.modelSuggestions.appendChild(opt);
    }
  }

  _updateApiStatusDot() {
    const connected =
      this.settings.provider !== 'local' &&
      Boolean(this.settings.apiKey && this.settings.apiKey.trim().length > 5);
    this.ui.apiStatusDot.classList.toggle('connected', connected);
    this.ui.apiStatusDot.title = connected
      ? `Подключён ${this.settings.provider.toUpperCase()} API`
      : 'Локальный режим (API-ключ не задан)';
  }

  _updateBoardModeButton() {
    const isBoard = this.settings.boardMode;
    this.ui.boardModeBtn.classList.toggle('active', isBoard);
    this.ui.boardModeIcon.textContent = isBoard ? '⬛' : '🎥';
    this.ui.boardModeLabel.textContent = isBoard ? 'Доска' : 'Видео';
  }

  _bindEvents() {
    window.addEventListener('resize', () => this._resizeCanvases());

    // Camera overlay
    this.ui.startCameraBtn.addEventListener('click', () => this._startCamera());
    this.ui.useMouseModeBtn.addEventListener('click', () => {
      this.ui.cameraOverlay.hidden = true;
      this.settings.boardMode = true;
      this._updateBoardModeButton();
      this._showToast('Включён режим доски (рисование мышью / тачем)');
    });

    // Dock buttons
    this.ui.recognizeBtn.addEventListener('click', () => this._runRecognition());
    this.ui.undoBtn.addEventListener('click', () => this.undoLastStroke());
    this.ui.clearBtn.addEventListener('click', () => this.clearCanvas());

    this.ui.boardModeBtn.addEventListener('click', () => {
      this.settings.boardMode = !this.settings.boardMode;
      this._saveSettings();
      this._updateBoardModeButton();
    });

    this.ui.videoOpacitySlider.addEventListener('input', (e) => {
      const val = Number(e.target.value);
      this.settings.videoOpacity = val;
      this.ui.videoOpacityValue.textContent = `${val}%`;
      if (this.settings.boardMode && val > 0) {
        this.settings.boardMode = false;
        this._updateBoardModeButton();
      }
      this._saveSettings();
    });

    this.ui.autoRecognizeToggle.addEventListener('change', (e) => {
      this.settings.autoRecognize = e.target.checked;
      this._saveSettings();
      if (!this.settings.autoRecognize) {
        this._cancelAutoRecognize();
      }
    });

    // Guide toggle
    this.ui.toggleGuideBtn.addEventListener('click', () => {
      this.ui.gestureGuide.classList.toggle('hidden-guide');
    });
    this.ui.hideGuideBtn.addEventListener('click', () => {
      this.ui.gestureGuide.classList.add('hidden-guide');
    });

    // Result card actions
    const applyFix = () => {
      try {
        this.lastResult = solveExpression(this.ui.fixInput.value);
        this._renderResult(this.lastResult);
      } catch (err) {
        this._showToast(err.message);
      }
    };
    this.ui.fixBtn.addEventListener('click', applyFix);
    this.ui.fixInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') applyFix();
    });
    this.ui.closeResultBtn.addEventListener('click', () => {
      this.ui.resultCard.classList.add('collapsed');
    });
    this.ui.copyLatexBtn.addEventListener('click', () => {
      if (this.lastResult?.latex) {
        this._copyText(this.lastResult.latex, 'LaTeX скопирован!');
      }
    });
    this.ui.copyAnswerBtn.addEventListener('click', () => {
      if (this.lastResult?.answer) {
        this._copyText(this.lastResult.answer, 'Ответ скопирован!');
      }
    });

    // Settings modal
    this.ui.openSettingsBtn.addEventListener('click', () => {
      this._applySettingsToUI();
      this.ui.settingsModal.hidden = false;
    });
    this.ui.closeSettingsBtn.addEventListener('click', () => {
      this.ui.settingsModal.hidden = true;
    });
    this.ui.settingsModal.addEventListener('click', (e) => {
      if (e.target === this.ui.settingsModal) {
        this.ui.settingsModal.hidden = true;
      }
    });

    this.ui.providerSelect.addEventListener('change', () => this._syncProviderUI());

    this.ui.toggleKeyVisibilityBtn.addEventListener('click', () => {
      const isPwd = this.ui.apiKeyInput.type === 'password';
      this.ui.apiKeyInput.type = isPwd ? 'text' : 'password';
      this.ui.toggleKeyVisibilityBtn.textContent = isPwd ? 'Скрыть' : 'Показать';
    });

    this.ui.fetchModelsBtn.addEventListener('click', async () => {
      const key = this.ui.apiKeyInput.value.trim();
      if (!key) {
        this._showToast('Сначала вставьте API-ключ Gemini');
        return;
      }
      this.ui.fetchModelsBtn.disabled = true;
      this.ui.fetchModelsBtn.textContent = '…';
      try {
        const models = await fetchAvailableGeminiModels(key);
        if (models.length > 0) {
          this._populateModelSuggestions(models);
          // Pick a fast flash model if available
          const best = models.find((m) => m.includes('flash')) || models[0];
          this.ui.modelInput.value = best;
          this._showToast(`Найдено ${models.length} моделей. Выбрана: ${best}`);
        } else {
          this._showToast('Доступных моделей не найдено');
        }
      } catch (err) {
        this._showToast(err.message);
      } finally {
        this.ui.fetchModelsBtn.disabled = false;
        this.ui.fetchModelsBtn.textContent = 'Обновить';
      }
    });

    this.ui.saveSettingsBtn.addEventListener('click', () => {
      this.settings.provider = this.ui.providerSelect.value;
      this.settings.apiKey = this.ui.apiKeyInput.value.trim();
      this.settings.model = this.ui.modelInput.value.trim() || DEFAULT_MODELS[this.settings.provider]?.[0] || '';
      this.settings.palmAction = this.ui.palmActionSelect.value;
      this.settings.penColor = this.ui.penColorInput.value;
      this.settings.penWidth = Number(this.ui.penWidthSelect.value) || 6;
      this.settings.showSkeleton = this.ui.showSkeletonToggle.checked;

      this._saveSettings();
      this._applySettingsToUI();
      this.ui.settingsModal.hidden = true;
      this._showToast('Настройки сохранены');
    });

    this.ui.resetSettingsBtn.addEventListener('click', () => {
      this.settings = { ...DEFAULT_SETTINGS };
      this._saveSettings();
      this._applySettingsToUI();
      this._showToast('Настройки сброшены');
    });

    // Keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      if (!this.ui.settingsModal.hidden) {
        if (e.key === 'Escape') this.ui.settingsModal.hidden = true;
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        this.undoLastStroke();
      } else if (e.key === 'Delete') {
        this.clearCanvas();
      } else if (e.key === 'Enter') {
        this._runRecognition();
      }
    });

    // Pointer / Mouse fallback drawing directly on top canvas
    this.drawCanvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      this.isMouseDrawing = true;
      this._cancelAutoRecognize();
      this.drawCanvas.setPointerCapture(e.pointerId);
      const pt = this._pointerToCanvas(e);
      this._beginNewStroke(pt);
    });

    this.drawCanvas.addEventListener('pointermove', (e) => {
      if (!this.isMouseDrawing || !this.currentStroke) return;
      const pt = this._pointerToCanvas(e);
      this._appendPointToStroke(pt);
    });

    const endMouseStroke = () => {
      if (!this.isMouseDrawing) return;
      this.isMouseDrawing = false;
      this._commitCurrentStroke();
    };

    this.drawCanvas.addEventListener('pointerup', endMouseStroke);
    this.drawCanvas.addEventListener('pointercancel', endMouseStroke);
  }

  _pointerToCanvas(e) {
    const rect = this.drawCanvas.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) * (this.drawCanvas.width / rect.width),
      y: (e.clientY - rect.top) * (this.drawCanvas.height / rect.height),
    };
  }

  async _startCamera() {
    this.ui.startCameraBtn.disabled = true;
    this.ui.startCameraBtn.textContent = 'Подключение камеры…';
    try {
      await this.tracker.start();
      this.ui.cameraOverlay.hidden = true;
      this._showToast('Камера активна — поднимите указательный палец ☝️');
    } catch (err) {
      this.ui.overlayTitle.textContent = 'Не удалось включить камеру';
      this.ui.overlayMessage.textContent =
        err?.message || 'Проверьте разрешения камеры в браузере (для веб-камеры нужен localhost или HTTPS).';
      this.ui.startCameraBtn.disabled = false;
      this.ui.startCameraBtn.textContent = 'Попробовать снова';
    }
  }

  _resizeCanvases() {
    const width = window.innerWidth;
    const height = window.innerHeight;
    const oldW = this.drawCanvas.width || width;
    const oldH = this.drawCanvas.height || height;

    // Rescale existing stroke points proportionally if viewport changed
    if (this.strokes.length > 0 && (oldW !== width || oldH !== height)) {
      const sx = width / oldW;
      const sy = height / oldH;
      for (const stroke of this.strokes) {
        for (const pt of stroke.points) {
          pt.x *= sx;
          pt.y *= sy;
        }
      }
    }

    this.videoCanvas.width = width;
    this.videoCanvas.height = height;
    this.drawCanvas.width = width;
    this.drawCanvas.height = height;
    this.strokeCacheCanvas.width = width;
    this.strokeCacheCanvas.height = height;
    this._updateVideoRect();
    this.strokeCacheDirty = true;
  }

  _updateVideoRect() {
    const w = this.videoCanvas.width;
    const h = this.videoCanvas.height;
    if (!this.latestVideoFrame) {
      this.videoRect = { offsetX: 0, offsetY: 0, drawW: w, drawH: h };
      return;
    }
    const srcW = this.latestVideoFrame.videoWidth || this.latestVideoFrame.width || w;
    const srcH = this.latestVideoFrame.videoHeight || this.latestVideoFrame.height || h;
    const scale = Math.max(w / srcW, h / srcH);
    const drawW = srcW * scale;
    const drawH = srcH * scale;
    this.videoRect = {
      offsetX: (w - drawW) / 2,
      offsetY: (h - drawH) / 2,
      drawW,
      drawH,
    };
  }

  /**
   * Callback from HandTracker (Virtual Pen State Machine).
   */
  _onHandFrame(frame) {
    this.latestVideoFrame = frame.image;
    this._updateVideoRect();
    this.latestLandmarks = frame.landmarks;
    this.penState = frame.state;
    this.palmProgress = frame.palmProgress;

    if (frame.fps > 0) {
      this.ui.fpsBadge.textContent = `${frame.fps} FPS`;
    }

    if (frame.point) {
      const { offsetX, offsetY, drawW, drawH } = this.videoRect;
      this.cursorPoint = {
        x: offsetX + frame.point.x * drawW,
        y: offsetY + frame.point.y * drawH,
      };
    } else {
      this.cursorPoint = null;
    }

    // Never connect an old stroke to a new position:
    // strokeEnded always finalizes; strokeStarted always allocates a fresh stroke.
    if (frame.strokeEnded) {
      this._commitCurrentStroke();
    }

    if (frame.strokeStarted && this.cursorPoint) {
      this._cancelAutoRecognize();
      this._beginNewStroke(this.cursorPoint);
    } else if (frame.state === PEN_STATE.DRAW && this.cursorPoint) {
      if (!this.currentStroke) {
        this._beginNewStroke(this.cursorPoint);
      } else {
        this._appendPointToStroke(this.cursorPoint);
      }
    }

    this._updateGestureBadge();
  }

  _beginNewStroke(point) {
    this.currentStroke = {
      color: this.settings.penColor,
      width: this.settings.penWidth,
      points: [{ x: point.x, y: point.y }],
    };
  }

  _appendPointToStroke(point) {
    const pts = this.currentStroke.points;
    const last = pts[pts.length - 1];
    // Skip micro-jitter (< 1.5 px movement)
    if (Math.hypot(point.x - last.x, point.y - last.y) < 1.5) return;
    pts.push({ x: point.x, y: point.y });
  }

  _commitCurrentStroke() {
    if (!this.currentStroke) return;
    if (this.currentStroke.points.length > 0) {
      this.strokes.push(this.currentStroke);
      this.strokeCacheDirty = true;
      this._scheduleAutoRecognizeIfEnabled();
    }
    this.currentStroke = null;
  }

  _handlePalmAction() {
    if (this.settings.palmAction === 'undo') {
      this.undoLastStroke();
    } else {
      this.clearCanvas();
    }
  }

  undoLastStroke() {
    this._cancelAutoRecognize();
    if (this.currentStroke) {
      this.currentStroke = null;
      return;
    }
    if (this.strokes.length === 0) {
      this._showToast('Нечего отменять');
      return;
    }
    this.strokes.pop();
    this.strokeCacheDirty = true;
    this._showToast('Последний штрих отменён');
    if (this.strokes.length > 0) {
      this._scheduleAutoRecognizeIfEnabled();
    }
  }

  clearCanvas() {
    this._cancelAutoRecognize();
    this.currentStroke = null;
    this.strokes = [];
    this.strokeCacheDirty = true;
    this._showToast('Холст очищен');
  }

  _scheduleAutoRecognizeIfEnabled() {
    if (!this.settings.autoRecognize || this.strokes.length === 0) return;
    this.autoDeadline = performance.now() + AUTO_RECOGNIZE_DELAY_MS;
    this.ui.autoCountdown.hidden = false;
  }

  _cancelAutoRecognize() {
    this.autoDeadline = null;
    this.ui.autoCountdown.hidden = true;
    this.ui.autoCountdown.textContent = '';
  }

  _updateGestureBadge() {
    const el = this.ui.gestureIndicator;
    el.classList.remove('state-draw', 'state-pause', 'state-palm', 'state-idle');

    if (this.penState === PEN_STATE.DRAW) {
      el.classList.add('state-draw');
      this.ui.gestureLabel.textContent = 'Рисую (Перо опущено)';
      this.ui.holdBarWrap.hidden = true;
    } else if (this.penState === PEN_STATE.PAUSE) {
      el.classList.add('state-pause');
      this.ui.gestureLabel.textContent = 'Пауза (Курсор)';
      this.ui.holdBarWrap.hidden = true;
    } else if (this.penState === PEN_STATE.PALM) {
      el.classList.add('state-palm');
      const actionText = this.settings.palmAction === 'undo' ? 'Отмена штриха' : 'Очистка холста';
      this.ui.gestureLabel.textContent = `Ладонь: ${actionText}`;
      this.ui.holdBarWrap.hidden = false;
      this.ui.holdBarFill.style.width = `${Math.round(this.palmProgress * 100)}%`;
    } else {
      el.classList.add('state-idle');
      this.ui.gestureLabel.textContent = this.tracker?.isRunning ? 'Нет руки в кадре' : 'Режим мыши / доски';
      this.ui.holdBarWrap.hidden = true;
    }
  }

  /**
   * Single optimized requestAnimationFrame loop.
   */
  _renderLoop(timestamp) {
    this._renderVideoLayer();
    this._renderDrawingLayer(timestamp);
    this._tickAutoRecognize(timestamp);
    this._rafId = requestAnimationFrame((ts) => this._renderLoop(ts));
  }

  _tickAutoRecognize(now) {
    if (this.autoDeadline === null) return;
    const remaining = this.autoDeadline - now;
    if (remaining <= 0) {
      this._cancelAutoRecognize();
      if (!this.isRecognizing && this.strokes.length > 0 && this.penState !== PEN_STATE.DRAW) {
        this._runRecognition();
      }
    } else {
      this.ui.autoCountdown.textContent = `${(remaining / 1000).toFixed(1)}с`;
    }
  }

  _renderVideoLayer() {
    const ctx = this.videoCtx;
    const w = this.videoCanvas.width;
    const h = this.videoCanvas.height;

    // Dark blackboard background
    ctx.fillStyle = '#0b1120';
    ctx.fillRect(0, 0, w, h);

    // Subtle blackboard grid when in board mode or low video opacity
    if (this.settings.boardMode || this.settings.videoOpacity < 45) {
      this._drawBoardGrid(ctx, w, h);
    }

    // Mirrored webcam feed (object-fit: cover, aligned with fingertip coordinates)
    if (!this.settings.boardMode && this.latestVideoFrame && this.settings.videoOpacity > 0) {
      const { offsetX, offsetY, drawW, drawH } = this.videoRect;
      ctx.save();
      ctx.globalAlpha = this.settings.videoOpacity / 100;
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(this.latestVideoFrame, offsetX, offsetY, drawW, drawH);
      ctx.restore();
    }

    // Optional debug skeleton
    if (this.settings.showSkeleton && this.latestLandmarks) {
      this._drawHandSkeleton(ctx, this.latestLandmarks);
    }
  }

  _drawBoardGrid(ctx, w, h) {
    const step = 44;
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = step; x < w; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    for (let y = step; y < h; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  _drawHandSkeleton(ctx, lm) {
    const { offsetX, offsetY, drawW, drawH } = this.videoRect;
    ctx.save();
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (const [a, b] of HAND_CONNECTIONS) {
      ctx.moveTo(offsetX + (1 - lm[a].x) * drawW, offsetY + lm[a].y * drawH);
      ctx.lineTo(offsetX + (1 - lm[b].x) * drawW, offsetY + lm[b].y * drawH);
    }
    ctx.stroke();

    ctx.fillStyle = 'rgba(248, 250, 252, 0.75)';
    for (let i = 0; i < lm.length; i++) {
      ctx.beginPath();
      ctx.arc(offsetX + (1 - lm[i].x) * drawW, offsetY + lm[i].y * drawH, i === 8 ? 5 : 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  _rebuildStrokeCache() {
    const ctx = this.strokeCacheCtx;
    ctx.clearRect(0, 0, this.strokeCacheCanvas.width, this.strokeCacheCanvas.height);
    for (const stroke of this.strokes) {
      this._drawSmoothStroke(ctx, stroke);
    }
    this.strokeCacheDirty = false;
  }

  _drawSmoothStroke(ctx, stroke) {
    const pts = stroke.points;
    if (!pts || pts.length === 0) return;

    ctx.save();
    ctx.strokeStyle = stroke.color || '#38bdf8';
    ctx.fillStyle = stroke.color || '#38bdf8';
    ctx.lineWidth = stroke.width || 6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.shadowColor = stroke.color || '#38bdf8';
    ctx.shadowBlur = 10;

    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, (stroke.width || 6) / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }

    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length - 1; i++) {
      const midX = (pts[i].x + pts[i + 1].x) / 2;
      const midY = (pts[i].y + pts[i + 1].y) / 2;
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
    ctx.restore();
  }

  _renderDrawingLayer(timestamp) {
    if (this.strokeCacheDirty) {
      this._rebuildStrokeCache();
    }

    const ctx = this.drawCtx;
    ctx.clearRect(0, 0, this.drawCanvas.width, this.drawCanvas.height);

    // Blit cached committed strokes in one GPU-friendly drawImage call
    ctx.drawImage(this.strokeCacheCanvas, 0, 0);

    // Draw live active stroke on top
    if (this.currentStroke) {
      this._drawSmoothStroke(ctx, this.currentStroke);
    }

    // Draw animated virtual pen cursor / reticle
    if (this.cursorPoint && this.penState !== PEN_STATE.NO_HAND) {
      this._drawCursor(ctx, this.cursorPoint, timestamp);
    }
  }

  _drawCursor(ctx, pt, timestamp) {
    ctx.save();
    const pulse = 1 + Math.sin(timestamp * 0.008) * 0.14;

    if (this.penState === PEN_STATE.DRAW) {
      // Glowing active ink tip
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, Math.max(5, this.settings.penWidth * 0.85), 0, Math.PI * 2);
      ctx.fillStyle = this.settings.penColor;
      ctx.shadowColor = this.settings.penColor;
      ctx.shadowBlur = 14;
      ctx.fill();
    } else if (this.penState === PEN_STATE.PAUSE) {
      // Semi-transparent animated hover reticle so user can aim numerator/denominator/exponents accurately
      const radius = 15 * pulse;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.82)';
      ctx.lineWidth = 2.2;
      ctx.stroke();

      // Subtle crosshair ticks
      ctx.beginPath();
      ctx.moveTo(pt.x - 6, pt.y);
      ctx.lineTo(pt.x + 6, pt.y);
      ctx.moveTo(pt.x, pt.y - 6);
      ctx.lineTo(pt.x, pt.y + 6);
      ctx.strokeStyle = 'rgba(248, 250, 252, 0.75)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // Center precision dot
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 2.5, 0, Math.PI * 2);
      ctx.fillStyle = '#f8fafc';
      ctx.fill();
    } else if (this.penState === PEN_STATE.PALM) {
      // Circular hold-to-clear progress ring
      const r = 24;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.25)';
      ctx.lineWidth = 4;
      ctx.stroke();

      if (this.palmProgress > 0) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * this.palmProgress);
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 4.5;
        ctx.lineCap = 'round';
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  /**
   * Trigger math recognition + math.js verification + KaTeX rendering.
   */
  async _runRecognition() {
    this._cancelAutoRecognize();
    if (this.isRecognizing) return;

    // Commit any active stroke before capturing
    if (this.currentStroke) {
      this._commitCurrentStroke();
    }

    if (this.strokes.length === 0) {
      this._showToast('Сначала нарисуйте формулу на холсте');
      return;
    }

    this.isRecognizing = true;
    this.ui.recognizeBtn.disabled = true;
    this.ui.resultCard.classList.remove('collapsed');
    this.ui.resultLoading.hidden = false;
    this.ui.resultError.hidden = true;
    this.ui.resultBody.hidden = true;
    this.ui.loadingText.textContent = 'Подготовка изображения…';

    try {
      const result = await recognizeAndSolve({
        strokes: this.strokes,
        canvasWidth: this.drawCanvas.width,
        canvasHeight: this.drawCanvas.height,
        settings: this.settings,
        onProgress: (msg) => {
          this.ui.loadingText.textContent = msg;
        },
      });

      this.lastResult = result;
      this._renderResult(result);
    } catch (err) {
      this.ui.resultLoading.hidden = true;
      this.ui.resultError.hidden = false;
      this.ui.resultError.textContent = err?.message || 'Ошибка распознавания формулы.';
    } finally {
      this.isRecognizing = false;
      this.ui.recognizeBtn.disabled = false;
    }
  }

  _renderResult(result) {
    this.ui.resultLoading.hidden = true;
    this.ui.resultError.hidden = true;
    this.ui.resultBody.hidden = false;

    this.ui.resultSourceBadge.textContent = result.sourceLabel || 'AI';
    this.ui.fixInput.value = result.latex || '';
    this.ui.verifiedBadge.hidden = !result.verified;

    // Render recognized formula via KaTeX
    this._renderLatexInto(this.ui.katexFormula, result.latex || '—', true);

    // Render final answer via KaTeX if it contains LaTeX commands, otherwise clean text
    const ans = result.answer || '—';
    if (/[\\^_{}]/.test(ans)) {
      this._renderLatexInto(this.ui.answerDisplay, ans, false);
    } else {
      this.ui.answerDisplay.textContent = ans;
    }

    // Render step-by-step solution (supporting inline $...$ KaTeX inside Russian explanations)
    this.ui.stepsList.innerHTML = '';
    if (result.steps && result.steps.length > 0) {
      this.ui.stepsSection.hidden = false;
      for (const step of result.steps) {
        const li = document.createElement('li');
        this._renderRichStep(li, String(step));
        this.ui.stepsList.appendChild(li);
      }
    } else {
      this.ui.stepsSection.hidden = true;
    }
  }

  _renderLatexInto(container, latex, displayMode) {
    container.innerHTML = '';
    if (typeof window.katex !== 'undefined') {
      try {
        window.katex.render(latex, container, {
          displayMode,
          throwOnError: false,
          strict: false,
        });
        return;
      } catch (_) {
        // fallback to plain text
      }
    }
    container.textContent = latex;
  }

  _renderRichStep(container, text) {
    // Support inline $...$ LaTeX segments inside step explanations
    const parts = text.split(/(\$[^$]+\$)/g);
    for (const part of parts) {
      if (part.startsWith('$') && part.endsWith('$') && part.length > 2) {
        const span = document.createElement('span');
        this._renderLatexInto(span, part.slice(1, -1), false);
        container.appendChild(span);
      } else {
        container.appendChild(document.createTextNode(part));
      }
    }
  }

  async _copyText(text, successMsg) {
    try {
      await navigator.clipboard.writeText(text);
      this._showToast(successMsg);
    } catch (_) {
      this._showToast('Не удалось скопировать в буфер обмена');
    }
  }

  _showToast(message) {
    this.ui.toast.textContent = message;
    this.ui.toast.classList.add('visible');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this.ui.toast.classList.remove('visible');
    }, 2600);
  }
}

function bootApp() {
  try {
    global.airMathApp = new AirMathApp();
  } catch (err) {
    console.error('Air Math Canvas boot error:', err);
    const title = document.getElementById('overlayTitle');
    const msg = document.getElementById('overlayMessage');
    if (title) title.textContent = 'Ошибка запуска';
    if (msg) msg.textContent = err?.message || String(err);
  }
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', bootApp);
} else {
  bootApp();
}
})(window);
