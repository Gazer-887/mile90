import React from 'react';
import { useI18n } from '@renderer/i18n';
import { useToast } from '@renderer/components/ui/Toast';

function WallpaperVideo({ token, reduceMotion, fallback }: {
  token: string;
  reduceMotion: boolean;
  fallback: React.ReactNode;
}) {
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = React.useState(false);
  const { t } = useI18n();
  const toast = useToast();

  React.useEffect(() => {
    const video = videoRef.current;
    if (!video || failed) return;

    const root = document.documentElement;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncPlayback = () => {
      if (reduceMotion || motion.matches || root.dataset.reducedMotion === 'true' ||
          document.hidden || !document.hasFocus()) {
        video.pause();
      } else if (video.paused) {
        // 正在申请的播放可能被失焦或换源中断。视频载入错误由 onError 提示。
        void video.play().catch(() => undefined);
      }
    };
    const observer = new MutationObserver(syncPlayback);
    observer.observe(root, { attributes: true, attributeFilter: ['data-reduced-motion'] });
    motion.addEventListener('change', syncPlayback);
    document.addEventListener('visibilitychange', syncPlayback);
    window.addEventListener('blur', syncPlayback);
    window.addEventListener('focus', syncPlayback);
    syncPlayback();

    return () => {
      observer.disconnect();
      motion.removeEventListener('change', syncPlayback);
      document.removeEventListener('visibilitychange', syncPlayback);
      window.removeEventListener('blur', syncPlayback);
      window.removeEventListener('focus', syncPlayback);
      video.pause();
    };
  }, [reduceMotion, failed]);

  if (failed) return fallback;
  return (
    <div className="wallpaper-layer" aria-hidden="true">
      <video
        ref={videoRef}
        className="wallpaper-video"
        src={`jiushililu-wallpaper://video/${token}`}
        muted
        loop
        playsInline
        preload="auto"
        disablePictureInPicture
        onError={() => {
          setFailed(true);
          toast?.show({ tone: 'error', message: t('common.wallpaperVideoUnavailable') });
        }}
      />
    </div>
  );
}

/**
 * 工作区壁纸层：图片与视频共用同一图层与构图变量。
 *
 * - 图片走真实 <img>（大尺寸 data URL 放进 CSS var() 会被浏览器丢弃）。
 * - 视频走宿主登记的令牌，`jiushililu-wallpaper://video/<token>` 由主进程按令牌
 *   流式返回本地文件；渲染层拿不到真实路径。
 * - 视频静音、循环、内联播放；系统要求减少动态时不自动播放，退回首帧静图。
 */
export const WallpaperLayer: React.FC<{
  src?: string | null;
  videoToken?: string | null;
  reduceMotion?: boolean;
}> = ({ src, videoToken, reduceMotion = false }) => {
  const image = src ? (
    <div className="wallpaper-layer" aria-hidden="true">
      <img src={src} alt="" decoding="async" draggable={false} />
    </div>
  ) : null;
  return videoToken ? (
    <WallpaperVideo key={videoToken} token={videoToken} reduceMotion={reduceMotion} fallback={image} />
  ) : image;
};
