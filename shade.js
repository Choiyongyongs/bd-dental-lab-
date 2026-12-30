/**
 * =========================================================================
 * BD Dental Lab - 쉐이드 포토 보정 스튜디오 (shade.js)
 * - 니콘 RAW(.NEF) + JPG/PNG/WEBP 로딩 (EXIF 방향 자동 보정)
 * - 2th 그레이카드 1클릭 화이트밸런스(선형 RGB 보정) + 선택적 노출 자동 맞춤
 * - 노출(EV), 색온도(K), 틴트, 채도, 흑백(명도 Value) 실시간 선형 색보정
 * - 치아 부위 드래그 복사 -> 이동/회전하여 3D Master 쉐이드 가이드와 직접 대조
 * - 원본 비교 (누르고 있기 / 좌우 분할 슬라이더)
 * - 원본 해상도 무손실 PNG 내보내기 / 고화질 JPG(95%) 내보내기
 * =========================================================================
 */

(function () {
  const PRESET_STORAGE_KEY = 'bd_shade_calibration_preset_v1';
  const MAX_PREVIEW_DIM = 1600;

  // sRGB <-> Linear RGB 고속 LUT (정확한 감마 2.2 / IEC 61966-2-1 변환)
  const SRGB_TO_LINEAR = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  const LINEAR_LUT_SIZE = 4096;
  const LINEAR_TO_SRGB = new Uint8Array(LINEAR_LUT_SIZE + 1);
  for (let i = 0; i <= LINEAR_LUT_SIZE; i++) {
    const l = i / LINEAR_LUT_SIZE;
    const s = l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
    LINEAR_TO_SRGB[i] = Math.max(0, Math.min(255, Math.round(s * 255)));
  }

  function linearToSrgb8(val) {
    if (val <= 0) return 0;
    if (val >= 1) return 255;
    return LINEAR_TO_SRGB[(val * LINEAR_LUT_SIZE + 0.5) | 0];
  }

  // 상태 객체
  const state = {
    initialized: false,
    hasImage: false,
    fileName: '',
    fileTypeLabel: '',
    origWidth: 0,
    origHeight: 0,

    // 원본 기준 전체 해상도 캔버스 (90도 회전/반전 원본 보존)
    baseFullCanvas: null,
    basePreviewCanvas: null,
    photoFineAngle: 0, // -45 ~ +45 미세 각도 회전

    // 원본 전체 해상도 캔버스 (내보내기용 - 미세회전 반영)
    fullSourceCanvas: null,
    // 프리뷰 원본 캔버스 및 ImageData (실시간 보정용)
    previewOriginalCanvas: null,
    previewSourceData: null,
    previewCalibratedCanvas: null,
    previewCalibratedData: null,

    // 보정 파라미터
    wbR: 1.0,
    wbG: 1.0,
    wbB: 1.0,
    wbSampleHex: '#808080',
    wbSampled: false,
    wbMode: 'wb_only', // 'wb_only' | 'gray18' | 'gray79'

    exposureEV: 0.0,     // -2.50 ~ +2.50
    tempKelvin: 5500,    // 3000 ~ 8500 (기준 5500K)
    tint: 0,             // -50 ~ +50
    saturation: 0,       // -100 ~ +100
    isBW: false,

    // 작업 모드: 'wb' | 'patch' | 'pen' | 'pan'
    toolMode: 'wb',

    // 펜 그리기 상태 (정규화 0~1 이미지 좌표로 저장 -> 확대/회전/원본내보내기 완벽 연동)
    penColor: '#ef4444',
    penSize: 4, // 1 ~ 20
    penStrokes: [], // { color, widthRel, points: [{ nx, ny }] }
    isDrawingPen: false,
    activePenStroke: null,
    penPopoverOpen: false,

    // 비교 기능
    holdingOriginal: false,

    // 뷰포트 줌/팬
    zoom: 1.0,
    panX: 0,
    panY: 0,
    isPanning: false,
    panStartX: 0,
    panStartY: 0,
    panOriginX: 0,
    panOriginY: 0,

    // 치아 조각 복사·비교 (정규화 0~1 이미지 좌표)
    patches: [], // { id, sx, sy, sw, sh, dx, dy, angleDeg }
    activePatchId: null,
    showPatchBorder: false,
    isSelectingPatch: false,
    selStartImg: null,
    selCurrImg: null,
    isDraggingPatch: false,
    dragPatchOffset: { x: 0, y: 0 },

    // 렌더링 예약
    rafPending: false,
    needsCalibration: true
  };

  // =========================================================================
  // 초기화 및 이벤트 바인딩
  // =========================================================================
  function initShadeModule() {
    if (state.initialized) {
      resizeDisplayCanvas();
      scheduleRender();
      return;
    }

    const viewport = document.getElementById('shade-viewport');
    const canvas = document.getElementById('shade-main-canvas');
    const fileInput = document.getElementById('shade-file-input');
    if (!viewport || !canvas) return;

    state.initialized = true;

    // 파일 선택
    if (fileInput) {
      fileInput.addEventListener('change', e => {
        const f = e.target.files && e.target.files[0];
        if (f) handleShadeFileLoad(f);
        e.target.value = '';
      });
    }

    // 드래그 앤 드롭
    ['dragenter', 'dragover'].forEach(ev => {
      viewport.addEventListener(ev, e => {
        e.preventDefault();
        e.stopPropagation();
        viewport.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach(ev => {
      viewport.addEventListener(ev, e => {
        e.preventDefault();
        e.stopPropagation();
        viewport.classList.remove('drag-over');
      });
    });
    viewport.addEventListener('drop', e => {
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleShadeFileLoad(f);
    });

    // 포인터 이벤트 (마우스 & 터치 통합)
    canvas.addEventListener('pointerdown', onCanvasPointerDown);
    canvas.addEventListener('contextmenu', e => {
      if (state.hasImage) e.preventDefault();
    });
    viewport.addEventListener('contextmenu', e => {
      if (state.hasImage) e.preventDefault();
    });
    window.addEventListener('pointermove', onCanvasPointerMove);
    window.addEventListener('pointerup', onCanvasPointerUp);
    window.addEventListener('pointercancel', onCanvasPointerUp);

    // 마우스 스크롤(휠) 확대/축소 (커서 위치 기준, 페이지 스크롤 방지)
    viewport.addEventListener('wheel', onViewportWheel, { passive: false });

    // 리사이즈 대응
    window.addEventListener('resize', () => {
      const tab = document.getElementById('tab-shade');
      if (tab && tab.classList.contains('active')) {
        resizeDisplayCanvas();
        scheduleRender();
      }
    });

    // 단축키 (1~5: 도구 전환 / Space: 원본 비교 / Delete·Backspace: 조각 삭제 / Ctrl+Z: 펜 되돌리기)
    window.addEventListener('keydown', e => {
      const tab = document.getElementById('tab-shade');
      if (!tab || !tab.classList.contains('active')) return;
      if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;

      // 숫자 단축키 1~5 (Ctrl/Alt/Meta 조합 아닐 때)
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === '1') {
          e.preventDefault();
          setShadeToolMode('wb');
          flashStatusPill('🎯 1. WB (2th 그레이카드 화이트밸런스)');
          return;
        }
        if (e.key === '2') {
          e.preventDefault();
          setShadeToolMode('patch');
          flashStatusPill('✂️ 2. 조각 (드래그 복사·비교)');
          return;
        }
        if (e.key === '3') {
          e.preventDefault();
          setShadeToolMode('pan');
          flashStatusPill('✋ 3. 이동 (화면 드래그 이동)');
          return;
        }
        if (e.key === '4') {
          e.preventDefault();
          setShadeToolMode('pen');
          flashStatusPill('✏️ 4. 펜 (사진 위 필기)');
          return;
        }
        if (e.key === '5') {
          e.preventDefault();
          toggleShadeBW();
          flashStatusPill(state.isBW ? '⬛ 5. 명도 (흑백 켜짐)' : '🌈 5. 명도 (컬러 복귀)');
          return;
        }
      }

      if (e.key === 'Escape' && state.penPopoverOpen) {
        closeShadePenPopover();
        return;
      }

      if (!state.hasImage) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && state.penStrokes.length > 0) {
        e.preventDefault();
        undoShadePenStroke();
        return;
      }
      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        setHoldingOriginal(true);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && state.activePatchId) {
        e.preventDefault();
        removeActiveShadePatch();
        flashStatusPill('🗑️ 선택한 비교 조각이 삭제되었습니다.');
      }
    });
    window.addEventListener('keyup', e => {
      if (e.code === 'Space' && state.holdingOriginal) {
        setHoldingOriginal(false);
      }
    });

    // 펜 설정 팝업 바깥 클릭 시 자동 닫기
    document.addEventListener('pointerdown', e => {
      if (!state.penPopoverOpen) return;
      const anchor = document.getElementById('shade-pen-anchor');
      if (anchor && !anchor.contains(e.target)) {
        closeShadePenPopover();
      }
    });

    updatePresetButtonState();
    updateShadeUIControls();
    resizeDisplayCanvas();
  }

  function resizeDisplayCanvas() {
    const viewport = document.getElementById('shade-viewport');
    const canvas = document.getElementById('shade-main-canvas');
    if (!viewport || !canvas) return;
    const rect = viewport.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    canvas.style.width = `${rect.width}px`;
    canvas.style.height = `${rect.height}px`;
  }

  // =========================================================================
  // 파일 로딩 (니콘 .NEF RAW + JPG / PNG / WEBP)
  // =========================================================================
  function showShadeLoading(show, text = '사진을 불러오는 중...') {
    const overlay = document.getElementById('shade-loading-overlay');
    const label = document.getElementById('shade-loading-text');
    if (label && text) label.innerText = text;
    if (overlay) overlay.classList.toggle('active', !!show);
  }

  async function handleShadeFileLoad(file) {
    if (!file) return;
    const name = file.name || 'image';
    const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
    const isRaw = ['nef', 'cr2', 'arw', 'dng', 'orf', 'rw2', 'pef', 'srw', 'tif', 'tiff'].includes(ext);

    showShadeLoading(true, isRaw ? `니콘 원본(${ext.toUpperCase()}) 고해상도 프레임 추출 중...` : '사진 불러오는 중...');

    try {
      let loadedCanvas = null;
      let typeLabel = ext ? ext.toUpperCase() : 'IMG';

      if (isRaw) {
        const buffer = await file.arrayBuffer();
        const result = await decodeRawOrTiffToCanvas(buffer, ext);
        loadedCanvas = result.canvas;
        typeLabel = result.label || `${ext.toUpperCase()} RAW`;
      } else {
        loadedCanvas = await decodeStandardImageToCanvas(file);
        typeLabel = ext ? ext.toUpperCase() : 'IMAGE';
      }

      if (!loadedCanvas || loadedCanvas.width < 10 || loadedCanvas.height < 10) {
        throw new Error('이미지 해상도를 읽을 수 없습니다.');
      }

      state.baseFullCanvas = loadedCanvas;
      state.fullSourceCanvas = loadedCanvas;
      state.photoFineAngle = 0;
      state.origWidth = loadedCanvas.width;
      state.origHeight = loadedCanvas.height;
      state.fileName = name;
      state.fileTypeLabel = typeLabel;
      state.hasImage = true;

      rebuildPreviewFromBaseFull();

      // 상태 초기화 (새 사진 열 때)
      state.patches = [];
      state.penStrokes = [];
      state.activePenStroke = null;
      state.isDrawingPen = false;
      state.activePatchId = null;
      state.holdingOriginal = false;
      resetShadeAdjustments(false);

      const dropzone = document.getElementById('shade-empty-dropzone');
      if (dropzone) dropzone.style.display = 'none';

      resizeDisplayCanvas();
      fitImageToViewport();
      updateFileMetaDisplay();
      updateShadeUIControls();
      state.needsCalibration = true;
      scheduleRender();
    } catch (err) {
      console.error('[Shade] File load error:', err);
      alert(`사진을 여는 중 오류가 발생했습니다.\n(${err.message || err})\n\n* 니콘 Z50 무손실/표준 압축 NEF 및 JPG/PNG 파일을 지원합니다.`);
    } finally {
      showShadeLoading(false);
    }
  }

  function decodeStandardImageToCanvas(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const c = document.createElement('canvas');
          c.width = img.naturalWidth;
          c.height = img.naturalHeight;
          const ctx = c.getContext('2d');
          ctx.drawImage(img, 0, 0);
          URL.revokeObjectURL(url);
          resolve(c);
        } catch (e) {
          URL.revokeObjectURL(url);
          reject(e);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('이미지 디코딩에 실패했습니다.'));
      };
      img.src = url;
    });
  }

  /**
   * 니콘 .NEF / TIFF 파일에서 EXIF 방향과 최대 해상도 이미지를 추출
   * 1) NEF 내부의 최대 해상도 내장 JPEG 프레임 추출 (Nikon Z50 풀해상도 5568x3712 지원, 초고속)
   * 2) 내장 JPEG가 없는 비압축 TIFF/DNG 등은 UTIF.js로 직접 디코딩
   */
  async function decodeRawOrTiffToCanvas(arrayBuffer, ext) {
    const bytes = new Uint8Array(arrayBuffer);
    const meta = readTiffBasicMeta(bytes);
    const orientation = meta.orientation || 1;
    const modelLabel = meta.model ? `${meta.model} (${ext.toUpperCase()})` : `${ext.toUpperCase()} RAW`;

    // 1) 가장 큰 내장 JPEG 추출 (Nikon NEF는 풀해상도 JPEG를 SubIFD에 내장)
    const jpegSlices = findEmbeddedJpegs(bytes);
    if (jpegSlices.length > 0) {
      // 가장 큰 것부터 디코딩 시도
      jpegSlices.sort((a, b) => (b.end - b.start) - (a.end - a.start));
      for (const slice of jpegSlices) {
        try {
          const blob = new Blob([bytes.subarray(slice.start, slice.end)], { type: 'image/jpeg' });
          const rawCanvas = await decodeBlobToCanvas(blob);
          // 썸네일이 아닌 고해상도 프레임(긴 변 800px 이상) 우선 채택
          if (Math.max(rawCanvas.width, rawCanvas.height) >= 800 || jpegSlices.length === 1) {
            const oriented = applyExifOrientation(rawCanvas, orientation);
            return { canvas: oriented, label: modelLabel };
          }
        } catch (e) {
          // 다음 후보 시도
        }
      }
    }

    // 2) Fallback: UTIF.js로 직접 TIFF/RAW 디코딩
    if (typeof window.UTIF !== 'undefined') {
      const ifds = window.UTIF.decode(arrayBuffer);
      if (ifds && ifds.length > 0) {
        // 가장 큰 픽셀 수의 IFD 선택
        let bestIfd = ifds[0];
        let bestArea = (bestIfd.width || 0) * (bestIfd.height || 0);
        for (const ifd of ifds) {
          const area = (ifd.width || 0) * (ifd.height || 0);
          if (area > bestArea) {
            bestArea = area;
            bestIfd = ifd;
          }
        }
        window.UTIF.decodeImage(arrayBuffer, bestIfd);
        const rgba = window.UTIF.toRGBA8(bestIfd);
        const c = document.createElement('canvas');
        c.width = bestIfd.width;
        c.height = bestIfd.height;
        const ctx = c.getContext('2d');
        const imgData = ctx.createImageData(bestIfd.width, bestIfd.height);
        imgData.data.set(rgba);
        ctx.putImageData(imgData, 0, 0);
        return { canvas: applyExifOrientation(c, orientation), label: modelLabel };
      }
    }

    throw new Error('이 RAW 파일에서 고해상도 이미지를 추출할 수 없습니다. 니콘 Z50 표준/무손실 NEF 또는 JPG 파일을 사용해 주세요.');
  }

  function decodeBlobToCanvas(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        c.getContext('2d').drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        resolve(c);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Embedded JPEG decode failed'));
      };
      img.src = url;
    });
  }

  // TIFF 헤더에서 Orientation(0x0112) 및 Camera Model(0x0110) 읽기
  function readTiffBasicMeta(bytes) {
    const result = { orientation: 1, model: '' };
    if (bytes.length < 16) return result;
    const isLE = bytes[0] === 0x49 && bytes[1] === 0x49;
    const isBE = bytes[0] === 0x4D && bytes[1] === 0x4D;
    if (!isLE && !isBE) return result;

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const getU16 = off => view.getUint16(off, isLE);
    const getU32 = off => view.getUint32(off, isLE);

    try {
      const ifdOffset = getU32(4);
      if (ifdOffset + 2 > bytes.length) return result;
      const numEntries = getU16(ifdOffset);
      for (let i = 0; i < numEntries; i++) {
        const entryOff = ifdOffset + 2 + i * 12;
        if (entryOff + 12 > bytes.length) break;
        const tag = getU16(entryOff);
        const count = getU32(entryOff + 4);
        if (tag === 0x0112) {
          result.orientation = getU16(entryOff + 8);
        } else if (tag === 0x0110 && count > 1 && count < 64) {
          const valOff = count <= 4 ? entryOff + 8 : getU32(entryOff + 8);
          if (valOff + count <= bytes.length) {
            let str = '';
            for (let j = 0; j < count - 1; j++) {
              const ch = bytes[valOff + j];
              if (ch === 0) break;
              str += String.fromCharCode(ch);
            }
            result.model = str.trim();
          }
        }
      }
    } catch (e) {
      // ignore metadata error
    }
    return result;
  }

  // NEF 바이너리 내 모든 유효 JPEG 스트림(SOI 0xFFD8 ~ EOI 0xFFD9) 위치 탐색
  function findEmbeddedJpegs(bytes) {
    const slices = [];
    const len = bytes.length;
    let i = 0;

    while (i < len - 4) {
      // JPEG SOI (FF D8) + 마커 시작 (FF)
      if (bytes[i] === 0xFF && bytes[i + 1] === 0xD8 && bytes[i + 2] === 0xFF) {
        const start = i;
        let pos = i + 2;
        let valid = false;

        // JPEG 세그먼트 헤더를 따라가며 정확한 SOS 이후 EOI 탐색
        while (pos < len - 2) {
          if (bytes[pos] !== 0xFF) {
            pos++;
            continue;
          }
          while (pos < len && bytes[pos] === 0xFF) pos++;
          if (pos >= len) break;
          const marker = bytes[pos++];

          // EOI
          if (marker === 0xD9) {
            const end = pos;
            if (end - start > 30000) {
              slices.push({ start, end });
            }
            i = end;
            valid = true;
            break;
          }
          // Standalone markers (RST0-RST7, SOI, TEM)
          if (marker === 0x00 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) {
            continue;
          }
          // Start of Scan (DA): 이후 엔트로피 데이터 끝(FF D9)까지 스캔
          if (marker === 0xDA) {
            if (pos + 2 > len) break;
            const segLen = (bytes[pos] << 8) | bytes[pos + 1];
            pos += segLen;
            while (pos < len - 1) {
              if (bytes[pos] === 0xFF) {
                const next = bytes[pos + 1];
                if (next === 0xD9) {
                  const end = pos + 2;
                  if (end - start > 30000) {
                    slices.push({ start, end });
                  }
                  i = end;
                  valid = true;
                  break;
                } else if (next === 0x00 || (next >= 0xD0 && next <= 0xD7)) {
                  pos += 2;
                  continue;
                }
              }
              pos++;
            }
            break;
          }
          // 일반 길이 포함 세그먼트
          if (pos + 2 > len) break;
          const segLen = (bytes[pos] << 8) | bytes[pos + 1];
          if (segLen < 2 || pos + segLen > len) break;
          pos += segLen;
        }

        if (!valid) i = start + 2;
      } else {
        i++;
      }
    }

    return slices;
  }

  function applyExifOrientation(srcCanvas, orientation) {
    if (!orientation || orientation === 1) return srcCanvas;
    const w = srcCanvas.width;
    const h = srcCanvas.height;
    const dst = document.createElement('canvas');
    const swap = orientation >= 5 && orientation <= 8;
    dst.width = swap ? h : w;
    dst.height = swap ? w : h;
    const ctx = dst.getContext('2d');

    switch (orientation) {
      case 2: ctx.transform(-1, 0, 0, 1, w, 0); break;
      case 3: ctx.transform(-1, 0, 0, -1, w, h); break;
      case 4: ctx.transform(1, 0, 0, -1, 0, h); break;
      case 5: ctx.transform(0, 1, 1, 0, 0, 0); break;
      case 6: ctx.transform(0, 1, -1, 0, h, 0); break;
      case 7: ctx.transform(0, -1, -1, 0, h, w); break;
      case 8: ctx.transform(0, -1, 1, 0, 0, w); break;
      default: break;
    }
    ctx.drawImage(srcCanvas, 0, 0);
    return dst;
  }

  // =========================================================================
  // 선형 RGB 색보정 엔진 (WB + 색온도 + 틴트 + 노출 + 채도 + 흑백)
  // =========================================================================
  function computeChannelMultipliers() {
    // 색온도(기준 5500K): 따뜻하게(+)면 R 증가/B 감소, 차갑게(-)면 B 증가/R 감소
    const tNorm = (state.tempKelvin - 5500) / 3000; // 대략 -0.83 ~ +1.0
    let tempR = Math.pow(2, tNorm * 0.45);
    let tempG = 1.0;
    let tempB = Math.pow(2, -tNorm * 0.45);

    // 틴트(-50 ~ +50): + 마젠타(G 감소), - 초록(G 증가)
    const tintNorm = state.tint / 50; // -1 ~ +1
    let tintR = Math.pow(2, tintNorm * 0.12);
    let tintG = Math.pow(2, -tintNorm * 0.24);
    let tintB = Math.pow(2, tintNorm * 0.12);

    // 휘도 정규화 (색온도/틴트 조절 시 밝기가 들쭉날쭉하지 않도록 보정)
    const lumTemp = 0.2126 * tempR + 0.7152 * tempG + 0.0722 * tempB;
    const lumTint = 0.2126 * tintR + 0.7152 * tintG + 0.0722 * tintB;
    tempR /= lumTemp; tempG /= lumTemp; tempB /= lumTemp;
    tintR /= lumTint; tintG /= lumTint; tintB /= lumTint;

    // 노출 (선형 광량 2^EV)
    const expMul = Math.pow(2, state.exposureEV);

    return {
      mR: state.wbR * tempR * tintR * expMul,
      mG: state.wbG * tempG * tintG * expMul,
      mB: state.wbB * tempB * tintB * expMul
    };
  }

  function applyCalibrationToImageData(srcImageData, dstImageData) {
    const src = srcImageData.data;
    const dst = dstImageData.data;
    const len = src.length;
    const { mR, mG, mB } = computeChannelMultipliers();
    const isBW = state.isBW;
    const satFactor = 1 + (state.saturation / 100);
    const hasSat = !isBW && Math.abs(state.saturation) > 0.01;

    for (let i = 0; i < len; i += 4) {
      let r = SRGB_TO_LINEAR[src[i]] * mR;
      let g = SRGB_TO_LINEAR[src[i + 1]] * mG;
      let b = SRGB_TO_LINEAR[src[i + 2]] * mB;

      if (isBW) {
        const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const g8 = linearToSrgb8(y);
        dst[i] = g8;
        dst[i + 1] = g8;
        dst[i + 2] = g8;
      } else {
        if (hasSat) {
          const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          r = y + (r - y) * satFactor;
          g = y + (g - y) * satFactor;
          b = y + (b - y) * satFactor;
        }
        dst[i] = linearToSrgb8(r);
        dst[i + 1] = linearToSrgb8(g);
        dst[i + 2] = linearToSrgb8(b);
      }
      dst[i + 3] = src[i + 3];
    }
  }

  function recomputePreviewCalibration() {
    if (!state.previewSourceData || !state.previewCalibratedData || !state.previewCalibratedCanvas) return;
    applyCalibrationToImageData(state.previewSourceData, state.previewCalibratedData);
    state.previewCalibratedCanvas.getContext('2d').putImageData(state.previewCalibratedData, 0, 0);
    state.needsCalibration = false;
  }

  // =========================================================================
  // 2th 그레이카드 1클릭 화이트밸런스 스포이드
  // =========================================================================
  function sampleGrayCardAtNormalized(nx, ny) {
    if (!state.previewSourceData) return;
    const w = state.previewSourceData.width;
    const h = state.previewSourceData.height;
    const cx = Math.max(0, Math.min(w - 1, Math.round(nx * w)));
    const cy = Math.max(0, Math.min(h - 1, Math.round(ny * h)));
    const radius = 7; // 15x15 평균 샘플링 (노이즈 제거)
    const data = state.previewSourceData.data;

    let sumR = 0, sumG = 0, sumB = 0;
    let sumSrgbR = 0, sumSrgbG = 0, sumSrgbB = 0;
    let count = 0;

    for (let y = Math.max(0, cy - radius); y <= Math.min(h - 1, cy + radius); y++) {
      for (let x = Math.max(0, cx - radius); x <= Math.min(w - 1, cx + radius); x++) {
        const idx = (y * w + x) * 4;
        const r8 = data[idx];
        const g8 = data[idx + 1];
        const b8 = data[idx + 2];
        sumR += SRGB_TO_LINEAR[r8];
        sumG += SRGB_TO_LINEAR[g8];
        sumB += SRGB_TO_LINEAR[b8];
        sumSrgbR += r8;
        sumSrgbG += g8;
        sumSrgbB += b8;
        count++;
      }
    }

    if (count === 0) return;

    const avgR = Math.max(sumR / count, 0.002);
    const avgG = Math.max(sumG / count, 0.002);
    const avgB = Math.max(sumB / count, 0.002);
    const avgLum = 0.2126 * avgR + 0.7152 * avgG + 0.0722 * avgB;

    // 선형 공간에서 R=G=B가 되도록 정확한 화이트밸런스 배수 계산
    let gainR = avgLum / avgR;
    let gainG = avgLum / avgG;
    let gainB = avgLum / avgB;

    // 극단적 클리핑/검정 영역 클릭 방어
    gainR = Math.max(0.35, Math.min(3.0, gainR));
    gainG = Math.max(0.35, Math.min(3.0, gainG));
    gainB = Math.max(0.35, Math.min(3.0, gainB));

    // 휘도 유지 정규화
    const normLum = 0.2126 * gainR + 0.7152 * gainG + 0.0722 * gainB;
    state.wbR = gainR / normLum;
    state.wbG = gainG / normLum;
    state.wbB = gainB / normLum;

    // 2th 그레이카드 기준점 재설정 시 색온도/틴트는 중립(5500K / 0)으로 리셋
    state.tempKelvin = 5500;
    state.tint = 0;

    // 선택적 노출 자동 보정 (18% 그레이 L*50 = linear 0.1842 / 밝은 그레이 L*79 = linear 0.549)
    if (state.wbMode === 'gray18') {
      const ev = Math.log2(0.1842 / Math.max(avgLum, 0.005));
      state.exposureEV = Math.max(-2.5, Math.min(2.5, Math.round(ev * 20) / 20));
    } else if (state.wbMode === 'gray79') {
      const ev = Math.log2(0.549 / Math.max(avgLum, 0.005));
      state.exposureEV = Math.max(-2.5, Math.min(2.5, Math.round(ev * 20) / 20));
    }

    const rHex = Math.round(sumSrgbR / count).toString(16).padStart(2, '0');
    const gHex = Math.round(sumSrgbG / count).toString(16).padStart(2, '0');
    const bHex = Math.round(sumSrgbB / count).toString(16).padStart(2, '0');
    state.wbSampleHex = `#${rHex}${gHex}${bHex}`;
    state.wbSampled = true;

    state.needsCalibration = true;
    updateShadeUIControls();
    scheduleRender();
    flashStatusPill(`🎯 2th 그레이카드 WB 적용 완료 (R×${state.wbR.toFixed(2)} G×${state.wbG.toFixed(2)} B×${state.wbB.toFixed(2)})`);
  }

  // =========================================================================
  // 캔버스 좌표 변환 및 렌더링
  // =========================================================================
  function getImageDisplayRect() {
    const canvas = document.getElementById('shade-main-canvas');
    if (!canvas || !state.previewOriginalCanvas) return null;
    const cw = canvas.width;
    const ch = canvas.height;
    const iw = state.previewOriginalCanvas.width;
    const ih = state.previewOriginalCanvas.height;

    const baseScale = Math.min((cw - 24) / iw, (ch - 24) / ih);
    const drawW = iw * baseScale * state.zoom;
    const drawH = ih * baseScale * state.zoom;
    const drawX = (cw - drawW) / 2 + state.panX;
    const drawY = (ch - drawH) / 2 + state.panY;

    return { x: drawX, y: drawY, w: drawW, h: drawH, cw, ch };
  }

  function clientToCanvasPoint(clientX, clientY) {
    const canvas = document.getElementById('shade-main-canvas');
    const rect = canvas.getBoundingClientRect();
    const dpr = canvas.width / rect.width;
    return {
      x: (clientX - rect.left) * dpr,
      y: (clientY - rect.top) * dpr
    };
  }

  function canvasToNormalizedImg(cx, cy) {
    const r = getImageDisplayRect();
    if (!r) return null;
    return {
      nx: (cx - r.x) / r.w,
      ny: (cy - r.y) / r.h
    };
  }

  function scheduleRender() {
    if (state.rafPending) return;
    state.rafPending = true;
    requestAnimationFrame(() => {
      state.rafPending = false;
      renderShadeCanvas();
    });
  }

  function renderShadeCanvas() {
    const canvas = document.getElementById('shade-main-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (!state.hasImage || !state.previewOriginalCanvas || !state.previewCalibratedCanvas) return;

    if (state.needsCalibration) {
      recomputePreviewCalibration();
    }

    const r = getImageDisplayRect();
    if (!r) return;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    if (state.holdingOriginal) {
      ctx.drawImage(state.previewOriginalCanvas, r.x, r.y, r.w, r.h);
    } else {
      ctx.drawImage(state.previewCalibratedCanvas, r.x, r.y, r.w, r.h);
    }

    // 치아 조각 복사 레이어 그리기 (보정 상태 실시간 연동!)
    if (!state.holdingOriginal && state.patches.length > 0) {
      const srcImg = state.previewCalibratedCanvas;
      drawPatchesOnContext(ctx, srcImg, r.x, r.y, r.w, r.h, true);
    }

    // 펜 글씨/필기 레이어 그리기
    if (!state.holdingOriginal && (state.penStrokes.length > 0 || state.activePenStroke)) {
      drawPenStrokesOnContext(ctx, r.x, r.y, r.w, r.h);
    }

    // 현재 드래그 중인 선택 박스
    if (state.isSelectingPatch && state.selStartImg && state.selCurrImg) {
      const x1 = r.x + Math.min(state.selStartImg.nx, state.selCurrImg.nx) * r.w;
      const y1 = r.y + Math.min(state.selStartImg.ny, state.selCurrImg.ny) * r.h;
      const bw = Math.abs(state.selCurrImg.nx - state.selStartImg.nx) * r.w;
      const bh = Math.abs(state.selCurrImg.ny - state.selStartImg.ny) * r.h;

      ctx.save();
      ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
      ctx.fillRect(x1, y1, bw, bh);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(x1, y1, bw, bh);
      ctx.restore();
    }
  }

  function drawPatchesOnContext(ctx, sourceImage, offsetX, offsetY, drawW, drawH, showSelectionUI) {
    const imgW = sourceImage.width;
    const imgH = sourceImage.height;

    state.patches.forEach(p => {
      const sx = p.sx * imgW;
      const sy = p.sy * imgH;
      const sw = p.sw * imgW;
      const sh = p.sh * imgH;

      const pw = p.sw * drawW;
      const ph = p.sh * drawH;
      const cx = offsetX + p.dx * drawW;
      const cy = offsetY + p.dy * drawH;

      ctx.save();
      ctx.translate(cx, cy);
      if (p.angleDeg) {
        ctx.rotate((p.angleDeg * Math.PI) / 180);
      }

      // 쉐이드 비교 시 그림자/테두리가 시야를 방해하지 않도록 옵션에 따라 표시
      if (showSelectionUI && state.showPatchBorder) {
        ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
        ctx.shadowBlur = 8;
      }
      ctx.drawImage(sourceImage, sx, sy, sw, sh, -pw / 2, -ph / 2, pw, ph);
      ctx.shadowBlur = 0;

      if (showSelectionUI && state.showPatchBorder) {
        const isActive = p.id === state.activePatchId;
        ctx.strokeStyle = isActive ? '#22c55e' : 'rgba(255, 255, 255, 0.8)';
        ctx.lineWidth = isActive ? 2.5 : 1.5;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(-pw / 2, -ph / 2, pw, ph);
      }

      ctx.restore();
    });
  }

  function hitTestPatch(nx, ny) {
    // 위에 있는(가장 최근) 조각부터 히트 테스트
    for (let i = state.patches.length - 1; i >= 0; i--) {
      const p = state.patches[i];
      const halfW = p.sw / 2;
      const halfH = p.sh / 2;
      // 회전 역변환
      let dx = nx - p.dx;
      let dy = ny - p.dy;
      if (p.angleDeg) {
        const rad = (-p.angleDeg * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const rx = dx * cos - dy * sin;
        const ry = dx * sin + dy * cos;
        dx = rx;
        dy = ry;
      }
      if (Math.abs(dx) <= halfW && Math.abs(dy) <= halfH) {
        return p;
      }
    }
    return null;
  }

  // =========================================================================
  // 마우스 / 터치 포인터 인터랙션
  // =========================================================================
  function onCanvasPointerDown(e) {
    if (!state.hasImage) return;
    const pt = clientToCanvasPoint(e.clientX, e.clientY);
    const r = getImageDisplayRect();
    if (!r) return;

    // 1. 우클릭(2) · 휠클릭(1) 또는 이동(팬) 모드 -> 어디서든 즉시 화면 드래그 이동
    if (e.button === 1 || e.button === 2 || state.toolMode === 'pan') {
      state.isPanning = true;
      state.panStartX = pt.x;
      state.panStartY = pt.y;
      state.panOriginX = state.panX;
      state.panOriginY = state.panY;
      const vp = document.getElementById('shade-viewport');
      if (vp) vp.classList.add('is-panning');
      e.preventDefault();
      return;
    }

    const norm = canvasToNormalizedImg(pt.x, pt.y);
    if (!norm) return;

    // 2. 펜 그리기 모드
    if (state.toolMode === 'pen') {
      if (state.penPopoverOpen) closeShadePenPopover();
      if (norm.nx >= 0 && norm.nx <= 1 && norm.ny >= 0 && norm.ny <= 1) {
        state.isDrawingPen = true;
        state.activePenStroke = {
          color: state.penColor || '#ef4444',
          widthRel: (Number(state.penSize) || 4) / 1000,
          points: [{ nx: norm.nx, ny: norm.ny }]
        };
        scheduleRender();
      }
      e.preventDefault();
      return;
    }

    // 3. 치아 조각 복사·비교 모드
    if (state.toolMode === 'patch') {
      const hit = hitTestPatch(norm.nx, norm.ny);
      if (hit) {
        // 기존 조각 잡아서 이동
        state.activePatchId = hit.id;
        state.isDraggingPatch = true;
        state.dragPatchOffset = { x: norm.nx - hit.dx, y: norm.ny - hit.dy };
        // 선택된 조각을 맨 위로 올림
        state.patches = state.patches.filter(p => p.id !== hit.id);
        state.patches.push(hit);
        updateShadeUIControls();
        scheduleRender();
      } else if (norm.nx >= 0 && norm.nx <= 1 && norm.ny >= 0 && norm.ny <= 1) {
        // 새 치아 부위 드래그 선택 시작
        state.isSelectingPatch = true;
        state.selStartImg = { nx: norm.nx, ny: norm.ny };
        state.selCurrImg = { nx: norm.nx, ny: norm.ny };
        scheduleRender();
      }
      e.preventDefault();
      return;
    }

    // 4. 2th 그레이카드 WB 스포이드 모드
    if (state.toolMode === 'wb') {
      if (norm.nx >= 0 && norm.nx <= 1 && norm.ny >= 0 && norm.ny <= 1) {
        sampleGrayCardAtNormalized(norm.nx, norm.ny);
      }
    }
  }

  function onCanvasPointerMove(e) {
    if (!state.hasImage) return;
    const pt = clientToCanvasPoint(e.clientX, e.clientY);
    const r = getImageDisplayRect();
    if (!r) return;

    if (state.isPanning) {
      state.panX = state.panOriginX + (pt.x - state.panStartX);
      state.panY = state.panOriginY + (pt.y - state.panStartY);
      scheduleRender();
      return;
    }

    const norm = canvasToNormalizedImg(pt.x, pt.y);
    if (!norm) return;

    if (state.isDrawingPen && state.activePenStroke) {
      const pts = state.activePenStroke.points;
      const clampedX = Math.max(0, Math.min(1, norm.nx));
      const clampedY = Math.max(0, Math.min(1, norm.ny));
      const last = pts[pts.length - 1];
      if (!last || Math.hypot(clampedX - last.nx, clampedY - last.ny) > 0.0008) {
        pts.push({ nx: clampedX, ny: clampedY });
        scheduleRender();
      }
      return;
    }

    if (state.isDraggingPatch && state.activePatchId) {
      const p = state.patches.find(item => item.id === state.activePatchId);
      if (p) {
        p.dx = norm.nx - state.dragPatchOffset.x;
        p.dy = norm.ny - state.dragPatchOffset.y;
        scheduleRender();
      }
      return;
    }

    if (state.isSelectingPatch && state.selStartImg) {
      state.selCurrImg = {
        nx: Math.max(0, Math.min(1, norm.nx)),
        ny: Math.max(0, Math.min(1, norm.ny))
      };
      scheduleRender();
    }
  }

  function onCanvasPointerUp() {
    if (state.isDrawingPen) {
      state.isDrawingPen = false;
      if (state.activePenStroke && state.activePenStroke.points.length > 0) {
        state.penStrokes.push(state.activePenStroke);
      }
      state.activePenStroke = null;
      updateShadeUIControls();
      scheduleRender();
    }
    if (state.isPanning) {
      state.isPanning = false;
      const vp = document.getElementById('shade-viewport');
      if (vp) vp.classList.remove('is-panning');
    }
    if (state.isDraggingPatch) {
      state.isDraggingPatch = false;
    }
    if (state.isSelectingPatch && state.selStartImg && state.selCurrImg) {
      const sx = Math.min(state.selStartImg.nx, state.selCurrImg.nx);
      const sy = Math.min(state.selStartImg.ny, state.selCurrImg.ny);
      const sw = Math.abs(state.selCurrImg.nx - state.selStartImg.nx);
      const sh = Math.abs(state.selCurrImg.ny - state.selStartImg.ny);

      state.isSelectingPatch = false;
      state.selStartImg = null;
      state.selCurrImg = null;

      // 너무 작은 오클릭 무시 (이미지 대비 1.2% 이상)
      if (sw >= 0.012 && sh >= 0.012) {
        const newPatch = {
          id: 'patch_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
          sx, sy, sw, sh,
          // 복사 직후 살짝 옆으로 오프셋해서 사용자가 바로 이동 가능함을 인지하도록 배치
          dx: Math.min(0.95, sx + sw / 2 + 0.03),
          dy: Math.min(0.95, sy + sh / 2 + 0.03),
          angleDeg: 0
        };
        state.patches.push(newPatch);
        state.activePatchId = newPatch.id;
        updateShadeUIControls();
        flashStatusPill('✂️ 치아 조각이 복사되었습니다! 조각을 드래그해 3D Master 쉐이드 가이드 위에 올려 비교하세요.');
      }
      scheduleRender();
    }
  }

  function onViewportWheel(e) {
    if (!state.hasImage) return;
    e.preventDefault();
    e.stopPropagation();

    const rawDelta = e.deltaY !== 0 ? e.deltaY : e.deltaX;
    if (rawDelta === 0) return;

    // Ctrl + 마우스 휠: 사진 기울기(미세 회전) 0.5° 단위 조절
    if (e.ctrlKey || e.metaKey) {
      const step = rawDelta < 0 ? 0.5 : -0.5;
      const curAngle = Number(state.photoFineAngle) || 0;
      const nextAngle = Math.max(-45, Math.min(45, Math.round((curAngle + step) * 2) / 2));
      updateShadePhotoFineAngle(nextAngle);
      flashStatusPill(`📐 기울기: ${nextAngle > 0 ? '+' : ''}${nextAngle.toFixed(1)}°`);
      return;
    }

    // 일반 마우스 휠: 커서 위치 기준 부드러운 확대/축소
    const clampedDelta = Math.max(-160, Math.min(160, rawDelta));
    const factor = Math.exp(-clampedDelta * 0.0018);
    const pt = clientToCanvasPoint(e.clientX, e.clientY);
    zoomShadeAtPoint(state.zoom * factor, pt.x, pt.y);
  }

  function zoomShadeAtPoint(targetZoom, anchorCanvasX, anchorCanvasY) {
    const canvas = document.getElementById('shade-main-canvas');
    if (!canvas || !state.previewOriginalCanvas) return;

    const oldRect = getImageDisplayRect();
    const newZoom = Math.max(0.5, Math.min(12.0, targetZoom));

    if (oldRect && oldRect.w > 0 && oldRect.h > 0) {
      const cw = canvas.width;
      const ch = canvas.height;
      const iw = state.previewOriginalCanvas.width;
      const ih = state.previewOriginalCanvas.height;
      const baseScale = Math.min((cw - 24) / iw, (ch - 24) / ih);

      // 마우스 커서가 가리키던 이미지 상의 정규화 위치 보존
      const nx = Math.max(0, Math.min(1, (anchorCanvasX - oldRect.x) / oldRect.w));
      const ny = Math.max(0, Math.min(1, (anchorCanvasY - oldRect.y) / oldRect.h));

      const newW = iw * baseScale * newZoom;
      const newH = ih * baseScale * newZoom;

      if (newZoom <= 1.0) {
        state.panX = 0;
        state.panY = 0;
      } else {
        const newDrawX = anchorCanvasX - nx * newW;
        const newDrawY = anchorCanvasY - ny * newH;
        state.panX = newDrawX - (cw - newW) / 2;
        state.panY = newDrawY - (ch - newH) / 2;
      }
    }

    state.zoom = newZoom;
    const label = document.getElementById('shade-zoom-label');
    if (label) label.innerText = `${Math.round(state.zoom * 100)}%`;
    scheduleRender();
  }

  // =========================================================================
  // 사진 회전 (90° 좌/우, 상하/좌우 반전, 미세 기울기 회전)
  // =========================================================================
  function rebuildPreviewFromBaseFull() {
    const base = state.baseFullCanvas;
    if (!base) return;
    state.origWidth = base.width;
    state.origHeight = base.height;

    const scale = Math.min(1, MAX_PREVIEW_DIM / Math.max(base.width, base.height));
    const pw = Math.max(1, Math.round(base.width * scale));
    const ph = Math.max(1, Math.round(base.height * scale));

    const basePrev = document.createElement('canvas');
    basePrev.width = pw;
    basePrev.height = ph;
    const bpCtx = basePrev.getContext('2d', { willReadFrequently: true });
    bpCtx.imageSmoothingEnabled = true;
    bpCtx.imageSmoothingQuality = 'high';
    bpCtx.drawImage(base, 0, 0, pw, ph);
    state.basePreviewCanvas = basePrev;

    applyFineRotationToPreview();
  }

  function createFineRotatedCanvas(srcCanvas, angleDeg) {
    const w = srcCanvas.width;
    const h = srcCanvas.height;
    const dst = document.createElement('canvas');
    dst.width = w;
    dst.height = h;
    const ctx = dst.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#1c1f26';
    ctx.fillRect(0, 0, w, h);
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate((angleDeg * Math.PI) / 180);
    ctx.drawImage(srcCanvas, -w / 2, -h / 2);
    ctx.restore();
    return dst;
  }

  function applyFineRotationToPreview() {
    if (!state.basePreviewCanvas) return;
    const angle = state.photoFineAngle || 0;
    const prevOrig = Math.abs(angle) < 0.01
      ? state.basePreviewCanvas
      : createFineRotatedCanvas(state.basePreviewCanvas, angle);

    const pw = prevOrig.width;
    const ph = prevOrig.height;
    const pCtx = prevOrig.getContext('2d', { willReadFrequently: true });

    state.previewOriginalCanvas = prevOrig;
    state.previewSourceData = pCtx.getImageData(0, 0, pw, ph);

    if (!state.previewCalibratedCanvas || state.previewCalibratedCanvas.width !== pw || state.previewCalibratedCanvas.height !== ph) {
      const prevCal = document.createElement('canvas');
      prevCal.width = pw;
      prevCal.height = ph;
      state.previewCalibratedCanvas = prevCal;
      state.previewCalibratedData = prevCal.getContext('2d').createImageData(pw, ph);
    }
    state.needsCalibration = true;
  }

  function rotateShadePhoto90(dir) {
    if (!state.hasImage || !state.baseFullCanvas) return;
    const src = state.baseFullCanvas;
    const sw = src.width;
    const sh = src.height;

    const dst = document.createElement('canvas');
    dst.width = sh;
    dst.height = sw;
    const ctx = dst.getContext('2d');

    ctx.save();
    if (dir > 0) {
      // 시계 방향 90도 (우회전)
      ctx.translate(sh, 0);
      ctx.rotate(Math.PI / 2);
    } else {
      // 반시계 방향 90도 (좌회전)
      ctx.translate(0, sw);
      ctx.rotate(-Math.PI / 2);
    }
    ctx.drawImage(src, 0, 0);
    ctx.restore();

    state.baseFullCanvas = dst;
    state.fullSourceCanvas = dst;

    // 기존 복사된 치아 비교 조각 좌표도 회전 방향에 맞춰 변환
    state.patches = state.patches.map(p => {
      if (dir > 0) {
        return {
          ...p,
          sx: 1 - (p.sy + p.sh),
          sy: p.sx,
          sw: p.sh,
          sh: p.sw,
          dx: 1 - p.dy,
          dy: p.dx
        };
      } else {
        return {
          ...p,
          sx: p.sy,
          sy: 1 - (p.sx + p.sw),
          sw: p.sh,
          sh: p.sw,
          dx: p.dy,
          dy: 1 - p.dx
        };
      }
    });

    // 펜 필기 좌표도 회전 방향에 맞춰 변환
    state.penStrokes = state.penStrokes.map(s => ({
      ...s,
      points: s.points.map(pt =>
        dir > 0
          ? { nx: 1 - pt.ny, ny: pt.nx }
          : { nx: pt.ny, ny: 1 - pt.nx }
      )
    }));

    rebuildPreviewFromBaseFull();
    updateFileMetaDisplay();
    scheduleRender();
    flashStatusPill(dir > 0 ? '↻ 사진을 오른쪽으로 90° 회전했습니다.' : '↺ 사진을 왼쪽으로 90° 회전했습니다.');
  }

  function flipShadePhoto(axis) {
    if (!state.hasImage || !state.baseFullCanvas) return;
    const src = state.baseFullCanvas;
    const w = src.width;
    const h = src.height;

    const dst = document.createElement('canvas');
    dst.width = w;
    dst.height = h;
    const ctx = dst.getContext('2d');

    ctx.save();
    if (axis === 'h') {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    } else {
      ctx.translate(0, h);
      ctx.scale(1, -1);
    }
    ctx.drawImage(src, 0, 0);
    ctx.restore();

    state.baseFullCanvas = dst;
    state.fullSourceCanvas = dst;

    state.patches = state.patches.map(p => {
      if (axis === 'h') {
        return {
          ...p,
          sx: 1 - (p.sx + p.sw),
          dx: 1 - p.dx,
          angleDeg: -(p.angleDeg || 0)
        };
      } else {
        return {
          ...p,
          sy: 1 - (p.sy + p.sh),
          dy: 1 - p.dy,
          angleDeg: -(p.angleDeg || 0)
        };
      }
    });

    // 펜 필기 좌표도 반전 방향에 맞춰 변환
    state.penStrokes = state.penStrokes.map(s => ({
      ...s,
      points: s.points.map(pt =>
        axis === 'h'
          ? { nx: 1 - pt.nx, ny: pt.ny }
          : { nx: pt.nx, ny: 1 - pt.ny }
      )
    }));

    rebuildPreviewFromBaseFull();
    updateShadeUIControls();
    scheduleRender();
    flashStatusPill(axis === 'h' ? '⇄ 사진을 좌우 반전했습니다.' : '⇅ 사진을 상하 반전했습니다.');
  }

  function updateShadePhotoFineAngle(deg) {
    if (!state.hasImage) return;
    const num = Number(deg);
    if (isNaN(num)) return;
    state.photoFineAngle = Math.max(-45, Math.min(45, num));
    applyFineRotationToPreview();
    updateShadeUIControls();
    scheduleRender();
  }

  // =========================================================================
  // UI 제어 함수 (전역 노출)
  // =========================================================================
  function triggerShadeFileUpload() {
    const inp = document.getElementById('shade-file-input');
    if (inp) inp.click();
  }

  function setShadeToolMode(mode) {
    state.toolMode = mode;
    if (mode !== 'pen') {
      closeShadePenPopover();
    }
    const vp = document.getElementById('shade-viewport');
    if (vp) {
      vp.classList.remove('mode-wb', 'mode-patch', 'mode-pen', 'mode-pan');
      vp.classList.add(`mode-${mode}`);
    }
    updateShadeUIControls();
  }

  function drawPenStrokesOnContext(ctx, offsetX, offsetY, drawW, drawH) {
    const allStrokes = state.activePenStroke
      ? [...state.penStrokes, state.activePenStroke]
      : state.penStrokes;
    if (!allStrokes || allStrokes.length === 0) return;

    const refDim = Math.max(drawW, drawH);
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    allStrokes.forEach(stroke => {
      const pts = stroke.points;
      if (!pts || pts.length === 0) return;
      const lineWidth = Math.max(1.2, (stroke.widthRel || 0.004) * refDim);
      ctx.strokeStyle = stroke.color || '#ef4444';
      ctx.fillStyle = stroke.color || '#ef4444';
      ctx.lineWidth = lineWidth;

      if (pts.length === 1) {
        const x = offsetX + pts[0].nx * drawW;
        const y = offsetY + pts[0].ny * drawH;
        ctx.beginPath();
        ctx.arc(x, y, lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
        return;
      }

      ctx.beginPath();
      let prevX = offsetX + pts[0].nx * drawW;
      let prevY = offsetY + pts[0].ny * drawH;
      ctx.moveTo(prevX, prevY);

      for (let i = 1; i < pts.length; i++) {
        const currX = offsetX + pts[i].nx * drawW;
        const currY = offsetY + pts[i].ny * drawH;
        const midX = (prevX + currX) / 2;
        const midY = (prevY + currY) / 2;
        ctx.quadraticCurveTo(prevX, prevY, midX, midY);
        prevX = currX;
        prevY = currY;
      }
      ctx.lineTo(prevX, prevY);
      ctx.stroke();
    });

    ctx.restore();
  }

  function toggleShadePenTool(ev) {
    if (ev) ev.stopPropagation();
    const wasPen = state.toolMode === 'pen';
    setShadeToolMode('pen');
    if (wasPen) {
      state.penPopoverOpen = !state.penPopoverOpen;
    } else {
      state.penPopoverOpen = true;
    }
    const pop = document.getElementById('shade-pen-popover');
    if (pop) pop.classList.toggle('open', state.penPopoverOpen);
    updateShadeUIControls();
  }

  function closeShadePenPopover() {
    state.penPopoverOpen = false;
    const pop = document.getElementById('shade-pen-popover');
    if (pop) pop.classList.remove('open');
  }

  function setShadePenColor(color) {
    state.penColor = color || '#ef4444';
    if (state.toolMode !== 'pen') setShadeToolMode('pen');
    updateShadeUIControls();
  }

  function setShadePenSize(size) {
    const n = Math.max(1, Math.min(20, parseInt(size, 10) || 4));
    state.penSize = n;
    if (state.toolMode !== 'pen') setShadeToolMode('pen');
    updateShadeUIControls();
  }

  function undoShadePenStroke() {
    if (!state.penStrokes || state.penStrokes.length === 0) return;
    state.penStrokes.pop();
    updateShadeUIControls();
    scheduleRender();
  }

  function clearShadePenStrokes() {
    if (!state.penStrokes || state.penStrokes.length === 0) return;
    state.penStrokes = [];
    state.activePenStroke = null;
    updateShadeUIControls();
    scheduleRender();
  }

  function setShadeWbMode(val) {
    state.wbMode = val || 'wb_only';
  }

  function resetShadeWB() {
    state.wbR = 1.0;
    state.wbG = 1.0;
    state.wbB = 1.0;
    state.wbSampleHex = '#808080';
    state.wbSampled = false;
    state.tempKelvin = 5500;
    state.tint = 0;
    state.needsCalibration = true;
    updateShadeUIControls();
    scheduleRender();
  }

  function updateShadeParam(param, value) {
    const num = Number(value);
    if (isNaN(num)) return;
    if (param === 'exposureEV') state.exposureEV = num;
    else if (param === 'tempKelvin') state.tempKelvin = num;
    else if (param === 'tint') state.tint = num;
    else if (param === 'saturation') state.saturation = num;

    state.needsCalibration = true;
    updateShadeUIControls();
    scheduleRender();
  }

  function toggleShadeBW() {
    state.isBW = !state.isBW;
    state.needsCalibration = true;
    updateShadeUIControls();
    scheduleRender();
  }

  function setHoldingOriginal(isHold) {
    if (!state.hasImage) return;
    state.holdingOriginal = !!isHold;
    const pill = document.getElementById('shade-status-pill');
    if (pill) {
      if (state.holdingOriginal) {
        pill.innerText = '👁️ 원본 보기 중';
        pill.classList.add('visible');
      } else {
        pill.classList.remove('visible');
      }
    }
    scheduleRender();
  }

  function setShadeZoom(newZoom) {
    const canvas = document.getElementById('shade-main-canvas');
    if (canvas && state.hasImage) {
      zoomShadeAtPoint(newZoom, canvas.width / 2, canvas.height / 2);
      return;
    }
    state.zoom = Math.max(0.5, Math.min(12.0, newZoom));
    if (state.zoom <= 1.01) {
      state.panX = 0;
      state.panY = 0;
    }
    const label = document.getElementById('shade-zoom-label');
    if (label) label.innerText = `${Math.round(state.zoom * 100)}%`;
    scheduleRender();
  }

  function fitImageToViewport() {
    state.zoom = 1.0;
    state.panX = 0;
    state.panY = 0;
    const label = document.getElementById('shade-zoom-label');
    if (label) label.innerText = '100%';
    scheduleRender();
  }

  function updateActivePatchAngle(deg) {
    const p = state.patches.find(item => item.id === state.activePatchId);
    if (!p) return;
    p.angleDeg = Number(deg) || 0;
    const lbl = document.getElementById('shade-patch-angle-val');
    if (lbl) lbl.innerText = `${p.angleDeg}°`;
    scheduleRender();
  }

  function toggleShadePatchBorder(checked) {
    state.showPatchBorder = !!checked;
    scheduleRender();
  }

  function removeActiveShadePatch() {
    if (!state.activePatchId) return;
    state.patches = state.patches.filter(p => p.id !== state.activePatchId);
    state.activePatchId = state.patches.length > 0 ? state.patches[state.patches.length - 1].id : null;
    updateShadeUIControls();
    scheduleRender();
  }

  function clearAllShadePatches() {
    state.patches = [];
    state.activePatchId = null;
    updateShadeUIControls();
    scheduleRender();
  }

  function resetShadeAdjustments(doRender = true) {
    state.wbR = 1.0;
    state.wbG = 1.0;
    state.wbB = 1.0;
    state.wbSampleHex = '#808080';
    state.wbSampled = false;
    state.exposureEV = 0.0;
    state.tempKelvin = 5500;
    state.tint = 0;
    state.saturation = 0;
    state.isBW = false;
    state.penStrokes = [];
    state.activePenStroke = null;
    if (state.photoFineAngle !== 0) {
      state.photoFineAngle = 0;
      applyFineRotationToPreview();
    }
    state.needsCalibration = true;
    if (doRender) {
      updateShadeUIControls();
      scheduleRender();
    }
  }

  // 현재 보정값 기억 / 다음 사진에 그대로 적용
  function saveShadeCalibrationPreset() {
    const preset = {
      wbR: state.wbR,
      wbG: state.wbG,
      wbB: state.wbB,
      wbSampleHex: state.wbSampleHex,
      wbSampled: state.wbSampled,
      exposureEV: state.exposureEV,
      tempKelvin: state.tempKelvin,
      tint: state.tint,
      saturation: state.saturation
    };
    try {
      localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify(preset));
      updatePresetButtonState();
      flashStatusPill('📋 현재 2th 보정값을 기억했습니다. 다음 사진에서 [기억값 적용]을 누르세요.');
    } catch (e) {}
  }

  function applyShadeCalibrationPreset() {
    try {
      const raw = localStorage.getItem(PRESET_STORAGE_KEY);
      if (!raw) {
        alert('기억된 보정값이 없습니다. 먼저 그레이카드 보정 후 [보정값 기억]을 눌러주세요.');
        return;
      }
      const p = JSON.parse(raw);
      state.wbR = Number(p.wbR) || 1.0;
      state.wbG = Number(p.wbG) || 1.0;
      state.wbB = Number(p.wbB) || 1.0;
      state.wbSampleHex = p.wbSampleHex || '#808080';
      state.wbSampled = !!p.wbSampled;
      state.exposureEV = Number(p.exposureEV) || 0;
      state.tempKelvin = Number(p.tempKelvin) || 5500;
      state.tint = Number(p.tint) || 0;
      state.saturation = Number(p.saturation) || 0;
      state.needsCalibration = true;
      updateShadeUIControls();
      scheduleRender();
      flashStatusPill('✨ 기억해 둔 보정값을 현재 사진에 적용했습니다!');
    } catch (e) {}
  }

  function updatePresetButtonState() {
    const btn = document.getElementById('btn-shade-apply-preset');
    if (!btn) return;
    const hasPreset = !!localStorage.getItem(PRESET_STORAGE_KEY);
    btn.disabled = !hasPreset || !state.hasImage;
  }

  // =========================================================================
  // 내보내기 (원본 해상도 무손실 PNG / 고화질 JPG 95%)
  // =========================================================================
  function exportShadeImage(format) {
    if (!state.hasImage || !state.fullSourceCanvas) {
      alert('먼저 보정할 사진을 열어주세요.');
      return;
    }

    const isPng = format === 'png';
    const includePatches = !!document.getElementById('shade-export-include-patches')?.checked;

    showShadeLoading(true, isPng ? '원본 해상도 무손실 PNG 생성 중...' : '원본 해상도 고화질 JPG 생성 중...');

    // UI 로딩 표시 후 다음 프레임에서 전체 해상도 처리
    setTimeout(() => {
      try {
        const exportBase = (state.baseFullCanvas && Math.abs(state.photoFineAngle || 0) >= 0.01)
          ? createFineRotatedCanvas(state.baseFullCanvas, state.photoFineAngle)
          : (state.baseFullCanvas || state.fullSourceCanvas);
        const w = exportBase.width;
        const h = exportBase.height;

        const outCanvas = document.createElement('canvas');
        outCanvas.width = w;
        outCanvas.height = h;
        const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });

        const srcCtx = exportBase.getContext('2d', { willReadFrequently: true });
        const srcData = srcCtx.getImageData(0, 0, w, h);
        const dstData = outCtx.createImageData(w, h);

        applyCalibrationToImageData(srcData, dstData);
        outCtx.putImageData(dstData, 0, 0);

        // 비교 조각 포함 옵션 체크 시 전체 해상도에 조각 합성
        if (includePatches && state.patches.length > 0) {
          const calibratedCopy = document.createElement('canvas');
          calibratedCopy.width = w;
          calibratedCopy.height = h;
          calibratedCopy.getContext('2d').drawImage(outCanvas, 0, 0);
          drawPatchesOnContext(outCtx, calibratedCopy, 0, 0, w, h, false);
        }

        // 펜으로 작성한 메모/글씨도 원본 해상도로 선명하게 합성
        if (state.penStrokes.length > 0) {
          drawPenStrokesOnContext(outCtx, 0, 0, w, h);
        }

        const baseName = state.fileName.replace(/\.[^.]+$/, '') || 'shade_photo';
        const suffix = state.isBW ? '_보정_흑백' : '_보정';
        const mime = isPng ? 'image/png' : 'image/jpeg';
        const ext = isPng ? 'png' : 'jpg';
        const quality = isPng ? undefined : 0.95;

        outCanvas.toBlob(blob => {
          showShadeLoading(false);
          if (!blob) {
            alert('이미지 생성에 실패했습니다.');
            return;
          }
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${baseName}${suffix}.${ext}`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(url), 5000);
        }, mime, quality);
      } catch (err) {
        console.error('[Shade] Export error:', err);
        showShadeLoading(false);
        alert('내보내기 중 오류가 발생했습니다: ' + (err.message || err));
      }
    }, 40);
  }

  // =========================================================================
  // UI 동기화 헬퍼
  // =========================================================================
  let statusPillTimer = null;
  function flashStatusPill(msg) {
    const pill = document.getElementById('shade-status-pill');
    if (!pill) return;
    pill.innerText = msg;
    pill.classList.add('visible');
    if (statusPillTimer) clearTimeout(statusPillTimer);
    statusPillTimer = setTimeout(() => {
      if (!state.holdingOriginal) {
        pill.classList.remove('visible');
      }
    }, 2800);
  }

  function updateFileMetaDisplay() {
    const el = document.getElementById('shade-file-meta');
    if (!el) return;
    if (!state.hasImage) {
      el.style.display = 'none';
      return;
    }
    el.style.display = 'inline-flex';
    el.innerHTML = `📷 <span>${escapeShadeHtml(state.fileName)}</span> <span style="color:#64748b;">|</span> <span style="color:#2563eb;">${state.origWidth} × ${state.origHeight}</span> <span style="color:#64748b;">|</span> <span>${escapeShadeHtml(state.fileTypeLabel)}</span>`;
  }

  function updateShadeUIControls() {
    const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
    const setTxt = (id, txt) => { const el = document.getElementById(id); if (el) el.innerText = txt; };

    // 슬라이더 & 값 표시
    setVal('shade-exposure-slider', state.exposureEV);
    setTxt('shade-exposure-val', `${state.exposureEV >= 0 ? '+' : ''}${state.exposureEV.toFixed(2)} EV`);

    setVal('shade-temp-slider', state.tempKelvin);
    setTxt('shade-temp-val', `${Math.round(state.tempKelvin)}K`);

    setVal('shade-tint-slider', state.tint);
    setTxt('shade-tint-val', `${state.tint > 0 ? '+' : ''}${state.tint}`);

    setVal('shade-sat-slider', state.saturation);
    setTxt('shade-sat-val', `${state.saturation > 0 ? '+' : ''}${state.saturation}%`);

    setVal('shade-photo-angle-slider', state.photoFineAngle || 0);
    setTxt('shade-photo-angle-val', `${(state.photoFineAngle || 0) > 0 ? '+' : ''}${(state.photoFineAngle || 0).toFixed(1)}°`);

    // 그레이카드 WB 표시
    const swatch = document.getElementById('shade-wb-swatch');
    if (swatch) swatch.style.backgroundColor = state.wbSampleHex;
    setTxt(
      'shade-wb-gains-text',
      state.wbSampled
        ? `R×${state.wbR.toFixed(2)} · G×${state.wbG.toFixed(2)} · B×${state.wbB.toFixed(2)}`
        : '미적용 (그레이카드 클릭)'
    );

    // 툴 버튼 활성 표시
    const btnWb = document.getElementById('btn-shade-tool-wb');
    const btnPatch = document.getElementById('btn-shade-tool-patch');
    const btnPen = document.getElementById('btn-shade-tool-pen');
    const btnPan = document.getElementById('btn-shade-tool-pan');
    const btnBw = document.getElementById('btn-shade-toggle-bw');

    if (btnWb) btnWb.classList.toggle('active-amber', state.toolMode === 'wb');
    if (btnPatch) btnPatch.classList.toggle('active-emerald', state.toolMode === 'patch');
    if (btnPen) btnPen.classList.toggle('active', state.toolMode === 'pen');
    if (btnPan) btnPan.classList.toggle('active', state.toolMode === 'pan');
    if (btnBw) btnBw.classList.toggle('active-dark', state.isBW);

    // 펜 설정 UI 동기화
    const penDot = document.getElementById('shade-pen-btn-dot');
    if (penDot) penDot.style.backgroundColor = state.penColor || '#ef4444';
    setVal('shade-pen-size-slider', state.penSize || 4);
    setTxt('shade-pen-size-val', `${state.penSize || 4}px`);
    document.querySelectorAll('.shade-pen-swatch').forEach(sw => {
      sw.classList.toggle('active', (sw.dataset.color || '').toLowerCase() === (state.penColor || '').toLowerCase());
    });
    document.querySelectorAll('.shade-pen-size-chip').forEach(ch => {
      ch.classList.toggle('active', Number(ch.dataset.size) === Number(state.penSize));
    });
    const btnPenUndo = document.getElementById('btn-shade-pen-undo');
    const btnPenClear = document.getElementById('btn-shade-pen-clear');
    const hasStrokes = state.penStrokes.length > 0;
    if (btnPenUndo) btnPenUndo.disabled = !hasStrokes;
    if (btnPenClear) btnPenClear.disabled = !hasStrokes;

    // 조각 컨트롤 상태
    const patchPanel = document.getElementById('shade-patch-controls');
    if (patchPanel) {
      patchPanel.style.display = state.patches.length > 0 ? 'flex' : 'none';
    }
    const activePatch = state.patches.find(p => p.id === state.activePatchId);
    if (activePatch) {
      setVal('shade-patch-angle-slider', activePatch.angleDeg || 0);
      setTxt('shade-patch-angle-val', `${activePatch.angleDeg || 0}°`);
    }
    setTxt('shade-patch-count', `${state.patches.length}개`);

    // 이미지 유무에 따른 버튼 활성화
    [
      'btn-shade-export-png',
      'btn-shade-export-jpg',
      'btn-shade-hold-orig',
      'btn-shade-save-preset',
      'btn-shade-rot-left',
      'btn-shade-rot-right',
      'btn-shade-flip-h',
      'btn-shade-flip-v',
      'shade-photo-angle-slider'
    ].forEach(id => {
      const b = document.getElementById(id);
      if (b) b.disabled = !state.hasImage;
    });
    updatePresetButtonState();
  }

  function escapeShadeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // 전역 함수 노출
  window.initShadeModule = initShadeModule;
  window.triggerShadeFileUpload = triggerShadeFileUpload;
  window.setShadeToolMode = setShadeToolMode;
  window.setShadeWbMode = setShadeWbMode;
  window.resetShadeWB = resetShadeWB;
  window.updateShadeParam = updateShadeParam;
  window.toggleShadeBW = toggleShadeBW;
  window.setHoldingOriginal = setHoldingOriginal;
  window.setShadeZoom = setShadeZoom;
  window.fitImageToViewport = fitImageToViewport;
  window.updateActivePatchAngle = updateActivePatchAngle;
  window.toggleShadePatchBorder = toggleShadePatchBorder;
  window.removeActiveShadePatch = removeActiveShadePatch;
  window.clearAllShadePatches = clearAllShadePatches;
  window.resetShadeAdjustments = resetShadeAdjustments;
  window.saveShadeCalibrationPreset = saveShadeCalibrationPreset;
  window.applyShadeCalibrationPreset = applyShadeCalibrationPreset;
  window.exportShadeImage = exportShadeImage;
  window.rotateShadePhoto90 = rotateShadePhoto90;
  window.flipShadePhoto = flipShadePhoto;
  window.updateShadePhotoFineAngle = updateShadePhotoFineAngle;
  window.toggleShadePenTool = toggleShadePenTool;
  window.closeShadePenPopover = closeShadePenPopover;
  window.setShadePenColor = setShadePenColor;
  window.setShadePenSize = setShadePenSize;
  window.undoShadePenStroke = undoShadePenStroke;
  window.clearShadePenStrokes = clearShadePenStrokes;
})();
