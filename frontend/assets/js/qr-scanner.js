/**
 * assets/js/qr-scanner.js
 * Scanner QR local no navegador, com troca de câmera e fechamento confiável.
 */
const QRScanner = (() => {
  const JS_QR_URL = "https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js";
  const CAPTURE_INTERVAL_MS = 200;
  const READ_COOLDOWN_MS = 1800;
  const SERVER_DECODE_INTERVAL_MS = 1000;

  let _stream = null;
  let _timer = null;
  let _container = null;
  let _callback = null;
  let _inputId = null;
  let _preferredCameraId = null;
  let _availableCameras = [];
  let _switching = false;
  let _decoding = false;
  let _retryAt = 0;
  let _barcodeDetector = null;
  let _jsQrLoadPending = false;
  let _videoEl = null;
  let _canvasEl = null;
  let _statusEl = null;
  let _selectEl = null;
  let _cancelBtnEl = null;
  let _refreshBtnEl = null;
  let _lastDecodedValue = "";
  let _lastReadAt = 0;
  let _frameHandler = null;
  let _onStop = null;
  let _onError = null;
  let _frameRequestActive = false;
  let _frameIntervalMs = 1000;
  let _serverDecodeOnMiss = false;
  let _nextFrameAt = 0;
  let _stopping = false;

  function _getBarcodeDetector() {
    if (_barcodeDetector !== null) return _barcodeDetector;
    if (!window.BarcodeDetector) {
      _barcodeDetector = false;
      return _barcodeDetector;
    }

    try {
      _barcodeDetector = new window.BarcodeDetector({
        formats: ["qr_code", "code_128", "ean_13", "ean_8", "upc_a", "upc_e"],
      });
    } catch {
      _barcodeDetector = false;
    }

    return _barcodeDetector;
  }

  function _buildUI() {
    const root = document.createElement("div");
    root.id = "cam-overlay";
    root.className = "overlay camera-overlay";
    root.innerHTML = `
      <section id="cam-container" class="modal cam-dialog">
        <h3><i class="ti ti-scan"></i> Aponte para o código</h3>
        <div class="cam-toolbar">
          <label for="cam-device-select">Câmera</label>
          <select id="cam-device-select"></select>
          <button class="cam-switch-btn" type="button" title="Trocar câmera">
            <span class="cam-switch-icon"><i class="ti ti-switch-vertical"></i></span>
            <span>Trocar câmera</span>
          </button>
        </div>
        <div class="cam-viewport">
          <video id="cam-video" autoplay playsinline muted></video>
          <canvas id="cam-canvas" style="display:none;"></canvas>
          <div class="cam-reticle" aria-hidden="true">
            <div class="cam-reticle-frame">
              <span class="cam-reticle-corner cam-reticle-corner--tl"></span>
              <span class="cam-reticle-corner cam-reticle-corner--tr"></span>
              <span class="cam-reticle-corner cam-reticle-corner--bl"></span>
              <span class="cam-reticle-corner cam-reticle-corner--br"></span>
              <span class="cam-reticle-scanline"></span>
            </div>
            <span class="cam-reticle-hint">Centralize o QR Code</span>
          </div>
        </div>
        <p class="cam-status">Inicializando câmera...</p>
        <button class="btn btn-danger cam-cancel-btn" type="button" aria-label="Fechar câmera">
          <i class="ti ti-x"></i> Cancelar
        </button>
      </section>`;

    document.body.appendChild(root);
    _container = root;
    _selectEl = root.querySelector("#cam-device-select");
    _refreshBtnEl = root.querySelector(".cam-switch-btn");
    _videoEl = root.querySelector("#cam-video");
    _canvasEl = root.querySelector("#cam-canvas");
    _statusEl = root.querySelector(".cam-status");
    _cancelBtnEl = root.querySelector(".cam-cancel-btn");

    root.addEventListener("modal:closed", () => {
      if (_container === root) stop();
    });
    _cancelBtnEl?.addEventListener("click", stop);
    _refreshBtnEl?.addEventListener("click", () => refreshCameras());
    _selectEl?.addEventListener("change", async (event) => {
      const deviceId = event.target.value || null;
      if (!deviceId || deviceId === _preferredCameraId) return;
      await switchCamera(deviceId);
    });

    Utils.openModal(root.id);
    return root;
  }

  async function _enumerateCameras() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((device) => device.kind === "videoinput");
  }

  function _fillCameraSelect() {
    const select = _selectEl;
    if (!select) return;

    select.innerHTML = "";

    if (!_availableCameras.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "Nenhuma câmera disponível";
      select.appendChild(option);
      select.disabled = true;
      return;
    }

    select.disabled = false;
    _availableCameras.forEach((camera, index) => {
      const option = document.createElement("option");
      option.value = camera.deviceId;
      option.textContent = camera.label || `Câmera ${index + 1}`;
      if (camera.deviceId === _preferredCameraId) option.selected = true;
      select.appendChild(option);
    });
  }

  async function refreshCameras() {
    try {
      _availableCameras = await _enumerateCameras();
      _fillCameraSelect();
      return _availableCameras;
    } catch (error) {
      console.error("Erro ao listar câmeras:", error);
      return [];
    }
  }

  async function _applySupportedFocus(track) {
    if (!track?.applyConstraints || typeof track.getCapabilities !== "function") return;

    let capabilities;
    try {
      capabilities = track.getCapabilities() || {};
    } catch (error) {
      console.warn("Não foi possível consultar o foco da câmera:", error);
      return;
    }

    const focusModes = Array.isArray(capabilities.focusMode) ? capabilities.focusMode : [];
    const focusMode = focusModes.includes("continuous")
      ? "continuous"
      : focusModes.includes("single-shot")
        ? "single-shot"
        : null;

    if (!focusMode) return;

    try {
      await track.applyConstraints({ advanced: [{ focusMode }] });
    } catch (error) {
      console.warn(`A câmera rejeitou o modo de foco ${focusMode}:`, error);
    }
  }

  async function _startStream(constraints) {
    const container = _container;
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    if (!container || _container !== container) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    _stream = stream;
    if (_videoEl) {
      _videoEl.style.transform = "none";
      _videoEl.style.webkitTransform = "none";
      _videoEl.style.filter = "none";
      _videoEl.srcObject = _stream;
      await _videoEl.play();
    }
    const track = _stream?.getVideoTracks?.()[0];
    void _applySupportedFocus(track);
  }

  async function _startWithPreferredCamera() {
    const container = _container;
    const candidates = [];

    if (_preferredCameraId) {
      candidates.push({ video: { deviceId: { exact: _preferredCameraId } } });
    }

    candidates.push(
      { video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } },
      { video: { facingMode: { ideal: "user" }, width: { ideal: 1280 }, height: { ideal: 720 } } },
      { video: { width: { ideal: 1280 }, height: { ideal: 720 } } },
      { video: true },
    );

    let lastError = null;
    for (const constraints of candidates) {
      try {
        await _startStream(constraints);
        return;
      } catch (error) {
        lastError = error;
        if (_container !== container) return;
      }
    }

    throw lastError || new Error("Câmera indisponível");
  }

  async function switchCamera(deviceId) {
    if (_switching) return;
    _switching = true;
    const container = _container;
    try {
      _preferredCameraId = deviceId;
      clearInterval(_timer);
      _timer = null;
      if (_stream) {
        _stream.getTracks().forEach((track) => track.stop());
        _stream = null;
      }
      if (_statusEl) _statusEl.textContent = "Trocando câmera...";
      await _startWithPreferredCamera();
      if (_container !== container) return;
      if (_statusEl) _statusEl.textContent = "Procurando código...";
      _timer = setInterval(_capture, CAPTURE_INTERVAL_MS);
      void refreshCameras();
    } catch (error) {
      Utils.toast("Não foi possível trocar a câmera: " + error.message, "error");
    } finally {
      _switching = false;
    }
  }

  async function _capture() {
    const now = Date.now();
    if (_decoding || now - _lastReadAt < READ_COOLDOWN_MS) return;
    if (!_videoEl || !_canvasEl || _videoEl.readyState < 2) return;

    const maxEdge = 1280;
    const scale = Math.min(1, maxEdge / Math.max(_videoEl.videoWidth, _videoEl.videoHeight));
    const width = Math.max(1, Math.round(_videoEl.videoWidth * scale));
    const height = Math.max(1, Math.round(_videoEl.videoHeight * scale));
    const ctx = _canvasEl.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;

    _canvasEl.width = width;
    _canvasEl.height = height;
    ctx.drawImage(_videoEl, 0, 0, width, height);

    let detector;
    let nativeDetectorFailed = false;
    _decoding = true;
    try {
      detector = _getBarcodeDetector();
      if (detector && typeof detector.detect === "function") {
        try {
          const detected = await detector.detect(_canvasEl);
          if (detected?.length) {
            const primary = String(detected[0].rawValue || detected[0].displayValue || "").trim();
            if (primary && primary !== _lastDecodedValue) {
              _lastDecodedValue = primary;
              _lastReadAt = Date.now();
              _onFound({ primary, type: "unknown", data: null, codes: [primary], source: "client" });
              return;
            }
          }
        } catch (error) {
          nativeDetectorFailed = true;
          if (_statusEl) _statusEl.textContent = "Procurando código...";
          console.debug("Leitor nativo indisponível neste quadro:", error);
        }
      }

      const jsQr = typeof window.jsQR === "function" ? window.jsQR : null;
      if (jsQr) {
        const imageData = ctx.getImageData(0, 0, width, height);
        const result = jsQr(imageData.data, imageData.width, imageData.height, {
          inversionAttempts: "dontInvert",
        });
        if (result?.data) {
          const candidate = String(result.data).trim();
          if (candidate && candidate !== _lastDecodedValue) {
            _lastDecodedValue = candidate;
            _lastReadAt = Date.now();
            _onFound({ primary: candidate, type: "unknown", data: null, codes: [candidate], source: "client" });
            return;
          }
        }
      }
    } catch (error) {
      if (detector && _statusEl) {
        _statusEl.textContent = "Não consegui ler ainda. Aponte melhor o código ou troque a câmera.";
      }
      console.debug("Falha na leitura local do código:", error);
    } finally {
      _decoding = false;
    }

    const container = _container;
    if (_frameHandler && !_frameRequestActive && now >= _nextFrameAt) {
      _frameRequestActive = true;
      _nextFrameAt = now + _frameIntervalMs;
      try {
        const found = await _frameHandler(_canvasEl.toDataURL("image/jpeg", 0.72));
        if (_container !== container) return;
        if (found?.disableVision) {
          if (_statusEl) _statusEl.textContent = found.message || "Tentando leitura local...";
          return;
        }
        if (found?.primary) {
          _lastDecodedValue = found.primary;
          _lastReadAt = Date.now();
          _onFound(found);
          return;
        }
        if (_statusEl) _statusEl.textContent = "Procurando código...";
      } catch (error) {
        if (_container === container && error?.name !== "AbortError" && _statusEl) {
          _statusEl.textContent = "Procurando código...";
        }
      } finally {
        _frameRequestActive = false;
      }
    }

    if (_container !== container || _frameRequestActive || _jsQrLoadPending || now < _retryAt) return;
    // Fallback para EAN/ISBN em navegadores sem BarcodeDetector.
    const needsServerDecode = _serverDecodeOnMiss
      || !detector
      || typeof detector.detect !== "function"
      || nativeDetectorFailed;
    if (needsServerDecode && typeof API !== "undefined" && API.qr?.decode && _canvasEl.toDataURL) {
      _decoding = true;
      try {
        const result = await API.qr.decode(_canvasEl.toDataURL("image/jpeg", 0.8));
        const primary = String(result?.primary || "").trim();
        if (primary && primary !== _lastDecodedValue) {
          _lastDecodedValue = primary;
          _lastReadAt = Date.now();
          _onFound(result);
          return;
        }
        _retryAt = Date.now() + SERVER_DECODE_INTERVAL_MS;
        if (_statusEl) _statusEl.textContent = "Procurando código de barras...";
      } catch {
        _retryAt = Date.now() + 1000;
      } finally {
        _decoding = false;
      }
    }
  }

  function _onFound(result) {
    const callback = _callback;
    const inputId = _inputId;
    stop();
    if (inputId) {
      const el = document.getElementById(inputId);
      if (el) {
        el.value = result.primary;
        el.dispatchEvent(new Event("input"));
      }
    }
    if (typeof callback === "function") callback(result);
    Utils.toast(`✅ Código lido — tipo: ${result.type || "desconhecido"}`, "success");
  }

  function stop() {
    if (_stopping) return;
    _stopping = true;
    const onStop = _onStop;

    try {
      clearInterval(_timer);
      _timer = null;

      if (_stream) {
        _stream.getTracks().forEach((track) => track.stop());
        _stream = null;
      }

      if (_videoEl) {
        _videoEl.pause?.();
        _videoEl.srcObject = null;
      }

      if (_container) {
        if (_container.classList.contains("open")) Utils.closeModal(_container.id);
        _container.remove();
      }
      _container = null;
      _callback = null;
      _inputId = null;
      _preferredCameraId = null;
      _availableCameras = [];
      _switching = false;
      _decoding = false;
      _retryAt = 0;
      _lastDecodedValue = "";
      _lastReadAt = 0;
      _frameHandler = null;
      _onStop = null;
      _frameRequestActive = false;
      _frameIntervalMs = 1000;
      _serverDecodeOnMiss = false;
      _nextFrameAt = 0;
      _barcodeDetector = null;
      _jsQrLoadPending = false;
      _videoEl = null;
      _canvasEl = null;
      _statusEl = null;
      _selectEl = null;
      _cancelBtnEl = null;
      _refreshBtnEl = null;
      _onError = null;
    } finally {
      _stopping = false;
      if (typeof onStop === "function") onStop();
    }
  }

  return {
    async start(inputId, cb, options = {}) {
      if (_stream || _container) stop();
      if (!_getBarcodeDetector() && typeof window.jsQR !== "function") {
        _jsQrLoadPending = true;
        Utils.loadScript(JS_QR_URL)
          .catch((error) => {
            console.warn("Leitura QR local indisponível:", error);
          })
          .finally(() => { _jsQrLoadPending = false; });
      }
      _inputId = inputId;
      _callback = cb;
      _frameHandler = typeof options.frameHandler === "function" ? options.frameHandler : null;
      _onStop = typeof options.onStop === "function" ? options.onStop : null;
      _onError = typeof options.onError === "function" ? options.onError : null;
      _frameIntervalMs = Math.max(1000, Number(options.frameIntervalMs) || 2000);
      _serverDecodeOnMiss = options.serverDecodeOnMiss === true;
      _nextFrameAt = 0;
      _buildUI();
      const container = _container;

      try {
        if (_statusEl) _statusEl.textContent = "Solicitando permissão da câmera...";
        await _startWithPreferredCamera();
        if (_container !== container) return;
        if (_statusEl) _statusEl.textContent = "Procurando código...";
        clearInterval(_timer);
        _timer = setInterval(_capture, CAPTURE_INTERVAL_MS);
        void refreshCameras();
      } catch (error) {
        if (_container !== container) return;
        if (_statusEl) _statusEl.textContent = "Câmera indisponível.";
        if (_onError) _onError(error);
        Utils.toast("Câmera indisponível: " + error.message, "error");
        stop();
      }
    },
    stop,
    destroy() { stop(); },
    refreshCameras,
    switchCamera,
  };
})();

window.QRScanner = QRScanner;