/**
 * 内容裁边视频播放器（媒体工作室）。
 *
 * 残余问题：不少录屏视频是“小窗口 + 大片纯色桌面”的 1440×900 画布，
 * 原生 `<video controls>` 会把整块灰底一起显示，看起来像播放器没有做尺寸适配。
 * 这里在加载首帧时用右下角背景色检测真实内容边界，裁到内容区域后用 canvas 播放，
 * 控制条（播放/进度/时间/静音）独立渲染，既保留完整交互又不再显示灰边。
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";

interface ContentCrop {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export interface CroppedVideoPlayerProps {
  src: string;
  rate?: number;
}

function detectContentCrop(video: HTMLVideoElement): ContentCrop | null {
  if (video.videoWidth <= 0 || video.videoHeight <= 0) return null;
  const canvas = document.createElement("canvas");
  const width = Math.min(1280, video.videoWidth);
  canvas.width = width;
  canvas.height = Math.max(2, Math.round((width * video.videoHeight) / video.videoWidth));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const at = (x: number, y: number): number => (y * canvas.width + x) * 4;
    const base = at(canvas.width - 1, canvas.height - 1);
    const bg = [pixels[base]!, pixels[base + 1]!, pixels[base + 2]!];
    const colHits = new Array<number>(canvas.width).fill(0);
    const rowHits = new Array<number>(canvas.height).fill(0);
    for (let y = 0; y < canvas.height; y += 2) {
      for (let x = 0; x < canvas.width; x += 2) {
        const i = at(x, y);
        if (
          Math.abs(pixels[i]! - bg[0]!) > 26 ||
          Math.abs(pixels[i + 1]! - bg[1]!) > 26 ||
          Math.abs(pixels[i + 2]! - bg[2]!) > 26
        ) {
          colHits[x]! += 1;
          rowHits[y]! += 1;
        }
      }
    }
    const minColHits = Math.max(3, Math.floor((canvas.height / 2) * 0.05));
    const minRowHits = Math.max(3, Math.floor((canvas.width / 2) * 0.05));
    let minX = canvas.width;
    let minY = canvas.height;
    let maxX = -1;
    let maxY = -1;
    for (let x = 0; x < canvas.width; x += 1) {
      if (colHits[x]! >= minColHits) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
    for (let y = 0; y < canvas.height; y += 1) {
      if (rowHits[y]! >= minRowHits) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX <= minX || maxY <= minY) return null;
    const pad = 4;
    const sx = Math.max(0, minX - pad);
    const sy = Math.max(0, minY - pad);
    const sw = Math.min(canvas.width - sx, maxX - minX + 1 + pad * 2);
    const sh = Math.min(canvas.height - sy, maxY - minY + 1 + pad * 2);
    if (sw * sh < canvas.width * canvas.height * 0.12) return null;
    return { sx, sy, sw, sh };
  } catch {
    return null;
  }
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function CroppedVideoPlayer({ src, rate = 1 }: CroppedVideoPlayerProps): ReactElement {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const [crop, setCrop] = useState<ContentCrop | null>(null);
  const [duration, setDuration] = useState(0);
  const [current, setCurrent] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [failed, setFailed] = useState(false);

  const draw = useCallback(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !crop || video.readyState < 2) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    try {
      ctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, canvas.width, canvas.height);
    } catch (err) {
      console.debug("[CroppedVideoPlayer] frame draw failed:", err);
    }
  }, [crop]);

  useEffect(() => {
    if (!crop) return;
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.width = Math.max(2, crop.sw);
      canvas.height = Math.max(2, crop.sh);
    }
    draw();
  }, [crop, draw]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = rate;
  }, [rate, crop]);

  useEffect(() => {
    if (!playing) {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      return;
    }
    const loop = (): void => {
      draw();
      rafRef.current = requestAnimationFrame(loop);
    };
    rafRef.current = requestAnimationFrame(loop);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [playing, draw]);

  const onLoaded = (): void => {
    const video = videoRef.current;
    if (!video) return;
    setDuration(Number.isFinite(video.duration) ? video.duration : 0);
    setFailed(false);
    const nextCrop = detectContentCrop(video) ?? {
      sx: 0,
      sy: 0,
      sw: video.videoWidth,
      sh: video.videoHeight,
    };
    setCrop(nextCrop);
  };

  const togglePlay = (): void => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      void video.play().catch(() => setPlaying(false));
    } else {
      video.pause();
    }
  };

  const seek = (value: number): void => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = value;
    setCurrent(value);
    requestAnimationFrame(() => draw());
  };

  const aspect = crop ? crop.sw / crop.sh : 16 / 9;
  const stageStyle: CSSProperties = {
    width: `min(100%, calc(60vh * ${Math.max(0.1, aspect).toFixed(4)}))`,
    display: "grid",
    gap: 8,
  };

  if (failed) {
    return <p className="resource-empty">无法加载媒体流</p>;
  }

  return (
    <div style={stageStyle} data-testid="cropped-video-player">
      <video
        ref={videoRef}
        src={src}
        playsInline
        preload="auto"
        muted={muted}
        className="nodrag"
        onLoadedData={onLoaded}
        onDurationChange={() => {
          const video = videoRef.current;
          if (video && Number.isFinite(video.duration)) setDuration(video.duration);
        }}
        onTimeUpdate={() => {
          const video = videoRef.current;
          if (video) {
            setCurrent(video.currentTime);
            if (!playing) draw();
          }
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onSeeked={() => draw()}
        onCanPlay={() => draw()}
        onError={() => setFailed(true)}
        style={{ position: "absolute", width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
      />
      <div style={{ position: "relative", width: "100%" }}>
        <canvas
          ref={canvasRef}
          width={crop?.sw ?? 1280}
          height={crop?.sh ?? 720}
          onClick={togglePlay}
          style={{
            width: "100%",
            aspectRatio: `${Math.max(0.1, aspect)}`,
            display: "block",
            background: "#0B0B0E",
            borderRadius: 8,
            cursor: "pointer",
          }}
        />
        <div
          style={{
            position: "absolute",
            left: 8,
            right: 8,
            bottom: 8,
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "6px 8px",
            borderRadius: 8,
            background: "rgba(10, 10, 14, 0.62)",
            backdropFilter: "blur(6px)",
          }}
        >
          <button type="button" className="btn tiny" onClick={togglePlay} style={{ minWidth: 52 }}>
            {playing ? "暂停" : "播放"}
          </button>
          <input
            type="range"
            min={0}
            max={Math.max(0.1, duration)}
            step={0.05}
            value={Math.min(current, duration || 0)}
            onChange={(event) => seek(Number(event.target.value))}
            style={{ flex: 1 }}
            aria-label="播放进度"
          />
          <span className="mono" style={{ fontSize: 10.5, color: "rgba(255,255,255,0.82)", flex: "none" }}>
            {formatTime(current)} / {formatTime(duration)}
          </span>
          <button type="button" className="btn tiny" onClick={() => setMuted((value) => !value)}>
            {muted ? "取消静音" : "静音"}
          </button>
        </div>
      </div>
    </div>
  );
}