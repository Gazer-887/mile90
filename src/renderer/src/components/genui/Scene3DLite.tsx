import React from 'react';
import { useI18n } from '@renderer/i18n';

/**
 * scene3d 的轻量渲染：CSS 3D（`transform-style: preserve-3d`）。
 *
 * 为什么不用 three.js：完整包 ~1.2MB min，而我们只支持 5 种基本形状、
 * 场景上限 5 个网格（见 limits.ts 的 maxMeshes）。用 CSS 3D 能达到同样的
 * 「看得见、能转」的效果，体积增加为 0。
 *
 * 诚实边界：这是**示意性**的 3D 预览，不做光照、阴影、材质与真实透视校正；
 * 复杂场景（大量网格、自定义几何）仍应引导用户改用其他表达方式。
 */

export interface SceneMeshLite {
  shape: string;
  color?: string | null;
  position?: [number, number, number] | null;
  rotation?: [number, number, number] | null;
  scale?: number | null;
}

const SHAPE_STYLE: Record<string, React.CSSProperties> = {
  box: { borderRadius: '2px' },
  sphere: { borderRadius: '50%' },
  cone: { clipPath: 'polygon(50% 0%, 100% 100%, 0% 100%)', borderRadius: '0' },
  cylinder: { borderRadius: '50% / 12%' },
  torus: { borderRadius: '50%', borderWidth: '14px', borderStyle: 'solid' },
};

function shapeStyle(shape: string, color: string): React.CSSProperties {
  const base: React.CSSProperties = {
    width: '88px',
    height: '88px',
    background: color,
    position: 'absolute',
    left: '50%',
    top: '50%',
    marginLeft: '-44px',
    marginTop: '-44px',
  };
  const extra = SHAPE_STYLE[shape] ?? SHAPE_STYLE.box;
  // torus 用粗边框 + 透明底模拟圆环
  if (shape === 'torus') {
    return { ...base, ...extra, background: 'transparent', borderColor: color };
  }
  return { ...base, ...extra };
}

export const Scene3DLite: React.FC<{ meshes: SceneMeshLite[] }> = ({ meshes }) => {
  const { t } = useI18n();
  const [angle, setAngle] = React.useState(28);
  const list = meshes.slice(0, 5);

  if (list.length === 0) {
    return (
      <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
        {t('genui.sceneEmpty')}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div
        role="img"
        aria-label={t('genui.sceneAriaLabel', { meshes: list.length })}
        className="relative h-[220px] w-full overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]"
        style={{ perspective: '720px' }}
      >
        <div
          className="absolute inset-0"
          style={{
            transformStyle: 'preserve-3d',
            transform: `rotateX(-18deg) rotateY(${angle}deg)`,
            transition: 'transform 120ms ease-out',
          }}
        >
          {list.map((mesh, index) => {
            const pos = mesh.position ?? [index * 40 - 80, 0, index * 30 - 60];
            const rot = mesh.rotation ?? [0, 0, 0];
            const scale = mesh.scale ?? 1;
            const color = mesh.color ?? 'var(--text-muted)';
            return (
              <div
                key={index}
                style={{
                  position: 'absolute',
                  left: '50%',
                  top: '50%',
                  transformStyle: 'preserve-3d',
                  transform: `translate3d(${pos[0]}px, ${pos[1]}px, ${pos[2]}px) rotateX(${rot[0]}deg) rotateY(${rot[1]}deg) rotateZ(${rot[2]}deg) scale(${scale})`,
                }}
              >
                <div style={shapeStyle(mesh.shape, color)} />
              </div>
            );
          })}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <label
          htmlFor="scene3d-rotate"
          className="shrink-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]"
        >
          {t('genui.sceneRotate')}
        </label>
        <input
          id="scene3d-rotate"
          type="range"
          min={-180}
          max={180}
          value={angle}
          onChange={(e) => setAngle(Number(e.target.value))}
          className="h-1 w-full cursor-pointer accent-[var(--text-primary)]"
        />
      </div>
      <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
        {t('genui.sceneSummary', { meshes: list.length })}
        {meshes.length > 5 ? t('genui.sceneLimited', { total: meshes.length }) : ''}
      </div>
    </div>
  );
};
