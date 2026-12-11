/** Solar Linear icons (CC BY 4.0, 480 Design) for the flow editor chrome. */
import type { ReactNode } from 'react';
import { solarIcons } from '../solar-icons';

export type IconName = keyof typeof solarIcons;

export function Icon({ name, size = 14, className }: { name: IconName; size?: number; className?: string }): ReactNode {
  const shapes = solarIcons[name];
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" aria-hidden="true" focusable="false">
      {shapes.map((shape: any, index: number) => {
        if (shape.tag === 'circle') return <circle key={index} cx={shape.cx} cy={shape.cy} r={shape.r} fill={shape.fill} stroke={shape.stroke} strokeWidth={shape.strokeWidth} />;
        if (shape.tag === 'ellipse') return <ellipse key={index} cx={shape.cx} cy={shape.cy} rx={shape.rx} ry={shape.ry} fill={shape.fill} stroke={shape.stroke} strokeWidth={shape.strokeWidth} />;
        return <path key={index} d={shape.d} fill={shape.fill} stroke={shape.stroke} strokeLinejoin={shape.strokeLinejoin} strokeLinecap={shape.strokeLinecap} strokeWidth={shape.strokeWidth} />;
      })}
    </svg>
  );
}
