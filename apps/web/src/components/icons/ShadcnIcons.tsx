import { useEffect } from 'react';
import { motion, useAnimation, useReducedMotion } from 'framer-motion';
import { cn } from '../../utils/cn';

/**
 * shadcn.io / lucide-animated style vector icons powered by Framer Motion.
 * Standardized on 24x24 viewBox, strokeWidth 1.75, round caps/joins, and subtle
 * spring micro-interactions on hover or active state (auto-disabled under reduced motion).
 */
export interface ShadcnIconProps {
  className?: string;
  size?: number;
  strokeWidth?: number;
  /** Trigger animation externally (e.g., when parent nav button is hovered). */
  animate?: boolean;
  /** Continuous spin for active loading states (used by RefreshCwIcon). */
  spinning?: boolean;
}

function useIconMotion(externalAnimate?: boolean) {
  const controls = useAnimation();
  const reduced = useReducedMotion();

  useEffect(() => {
    if (reduced) return;
    if (externalAnimate) {
      void controls.start('animate');
    } else {
      void controls.start('normal');
    }
  }, [externalAnimate, controls, reduced]);

  const handlers = reduced
    ? {}
    : {
        onMouseEnter: () => {
          void controls.start('animate');
        },
        onMouseLeave: () => {
          if (!externalAnimate) {
            void controls.start('normal');
          }
        },
      };

  return { controls, handlers };
}

export function ChartBarIcon({
  className,
  size = 16,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      {...handlers}
    >
      <path d="M3 3v16a2 2 0 0 0 2 2h16" />
      <motion.path
        d="M18 17V9"
        style={{ transformOrigin: '18px 17px' }}
        variants={{
          normal: { scaleY: 1, opacity: 1 },
          animate: {
            scaleY: [0.3, 1.08, 1],
            opacity: [0.6, 1, 1],
            transition: { duration: 0.38, delay: 0.12, ease: 'easeOut' },
          },
        }}
        initial="normal"
        animate={controls}
      />
      <motion.path
        d="M13 17V5"
        style={{ transformOrigin: '13px 17px' }}
        variants={{
          normal: { scaleY: 1, opacity: 1 },
          animate: {
            scaleY: [0.3, 1.08, 1],
            opacity: [0.6, 1, 1],
            transition: { duration: 0.38, delay: 0.06, ease: 'easeOut' },
          },
        }}
        initial="normal"
        animate={controls}
      />
      <motion.path
        d="M8 17v-3"
        style={{ transformOrigin: '8px 17px' }}
        variants={{
          normal: { scaleY: 1, opacity: 1 },
          animate: {
            scaleY: [0.3, 1.08, 1],
            opacity: [0.6, 1, 1],
            transition: { duration: 0.34, ease: 'easeOut' },
          },
        }}
        initial="normal"
        animate={controls}
      />
    </svg>
  );
}

export function PieChartIcon({
  className,
  size = 16,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      {...handlers}
    >
      <motion.path
        d="M21 12c.552 0 1.005-.449.95-.998a10 10 0 0 0-8.953-8.951c-.55-.055-.998.398-.998.95v8a1 1 0 0 0 1 1z"
        variants={{
          normal: { x: 0, y: 0 },
          animate: {
            x: [0, 1.4, 0],
            y: [0, -1.4, 0],
            transition: { duration: 0.45, ease: [0.22, 1, 0.36, 1] },
          },
        }}
        initial="normal"
        animate={controls}
      />
      <path d="M21.21 15.89A10 10 0 1 1 8 2.83" />
    </svg>
  );
}

export function LayersIcon({
  className,
  size = 16,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      {...handlers}
    >
      <motion.path
        d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"
        variants={{
          normal: { y: 0 },
          animate: { y: [0, -1.5, 0], transition: { duration: 0.4, ease: 'easeOut' } },
        }}
        initial="normal"
        animate={controls}
      />
      <motion.path
        d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12"
        variants={{
          normal: { y: 0 },
          animate: { y: [0, 0.4, 0], transition: { duration: 0.4, delay: 0.04 } },
        }}
        initial="normal"
        animate={controls}
      />
      <motion.path
        d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17"
        variants={{
          normal: { y: 0 },
          animate: { y: [0, 1.5, 0], transition: { duration: 0.4, delay: 0.08 } },
        }}
        initial="normal"
        animate={controls}
      />
    </svg>
  );
}

export function CheckSquareIcon({
  className,
  size = 16,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      {...handlers}
    >
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <motion.path
        d="m9 12 2 2 4-4"
        pathLength={1}
        strokeDasharray="1"
        variants={{
          normal: { strokeDashoffset: 0, opacity: 1 },
          animate: {
            strokeDashoffset: [1, 0],
            opacity: [0.3, 1],
            transition: { duration: 0.38, ease: 'easeOut' },
          },
        }}
        initial="normal"
        animate={controls}
      />
    </svg>
  );
}

export function TerminalIcon({
  className,
  size = 16,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      {...handlers}
    >
      <motion.polyline
        points="4 17 10 11 4 5"
        variants={{
          normal: { x: 0 },
          animate: { x: [0, 1.5, 0], transition: { duration: 0.35, ease: 'easeOut' } },
        }}
        initial="normal"
        animate={controls}
      />
      <motion.line
        x1="12"
        x2="20"
        y1="19"
        y2="19"
        variants={{
          normal: { opacity: 1 },
          animate: { opacity: [1, 0.2, 1], transition: { duration: 0.45, repeat: 1 } },
        }}
        initial="normal"
        animate={controls}
      />
    </svg>
  );
}

export function CpuIcon({
  className,
  size = 16,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      {...handlers}
    >
      <rect width="16" height="16" x="4" y="4" rx="2" />
      <motion.rect
        width="6"
        height="6"
        x="9"
        y="9"
        rx="1"
        variants={{
          normal: { scale: 1 },
          animate: { scale: [1, 0.84, 1], transition: { duration: 0.4, ease: 'easeInOut' } },
        }}
        style={{ transformOrigin: '12px 12px' }}
        initial="normal"
        animate={controls}
      />
      <path d="M15 2v2" />
      <path d="M15 20v2" />
      <path d="M2 15h2" />
      <path d="M2 9h2" />
      <path d="M20 15h2" />
      <path d="M20 9h2" />
      <path d="M9 2v2" />
      <path d="M9 20v2" />
    </svg>
  );
}

export function SlidersIcon({
  className,
  size = 16,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      {...handlers}
    >
      <line x1="21" x2="14" y1="4" y2="4" />
      <line x1="10" x2="3" y1="4" y2="4" />
      <line x1="21" x2="12" y1="12" y2="12" />
      <line x1="8" x2="3" y1="12" y2="12" />
      <line x1="21" x2="16" y1="20" y2="20" />
      <line x1="12" x2="3" y1="20" y2="20" />
      <motion.line
        x1="14"
        x2="14"
        y1="2"
        y2="6"
        variants={{
          normal: { x: 0 },
          animate: { x: [0, -2, 0], transition: { duration: 0.4 } },
        }}
        initial="normal"
        animate={controls}
      />
      <motion.line
        x1="8"
        x2="8"
        y1="10"
        y2="14"
        variants={{
          normal: { x: 0 },
          animate: { x: [0, 2.5, 0], transition: { duration: 0.4, delay: 0.05 } },
        }}
        initial="normal"
        animate={controls}
      />
      <motion.line
        x1="16"
        x2="16"
        y1="18"
        y2="22"
        variants={{
          normal: { x: 0 },
          animate: { x: [0, -2, 0], transition: { duration: 0.4, delay: 0.1 } },
        }}
        initial="normal"
        animate={controls}
      />
    </svg>
  );
}

export function UserCheckIcon({
  className,
  size = 16,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      {...handlers}
    >
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <motion.polyline
        points="16 11 18 13 22 9"
        pathLength={1}
        strokeDasharray="1"
        variants={{
          normal: { strokeDashoffset: 0, opacity: 1 },
          animate: {
            strokeDashoffset: [1, 0],
            opacity: [0.3, 1],
            transition: { duration: 0.38, ease: 'easeOut' },
          },
        }}
        initial="normal"
        animate={controls}
      />
    </svg>
  );
}

export function ActivityIcon({
  className,
  size = 16,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      {...handlers}
    >
      <motion.path
        d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"
        pathLength={1}
        strokeDasharray="1"
        variants={{
          normal: { strokeDashoffset: 0, opacity: 1 },
          animate: {
            strokeDashoffset: [1, 0],
            opacity: [0.5, 1],
            transition: { duration: 0.55, ease: 'easeInOut' },
          },
        }}
        initial="normal"
        animate={controls}
      />
    </svg>
  );
}

export function KeyRoundIcon({
  className,
  size = 16,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <motion.svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      variants={{
        normal: { rotate: 0 },
        animate: { rotate: [0, -14, 8, 0], transition: { duration: 0.45, ease: 'easeInOut' } },
      }}
      initial="normal"
      animate={controls}
      {...handlers}
    >
      <path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z" />
      <circle cx="16.5" cy="7.5" r=".5" fill="currentColor" />
    </motion.svg>
  );
}

export function ShieldCheckIcon({
  className,
  size = 16,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      {...handlers}
    >
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <motion.path
        d="m9 12 2 2 4-4"
        pathLength={1}
        strokeDasharray="1"
        variants={{
          normal: { strokeDashoffset: 0, opacity: 1 },
          animate: {
            strokeDashoffset: [1, 0],
            opacity: [0.3, 1],
            transition: { duration: 0.4, ease: 'easeOut' },
          },
        }}
        initial="normal"
        animate={controls}
      />
    </svg>
  );
}

export function SparklesIcon({
  className,
  size = 16,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      {...handlers}
    >
      <motion.path
        d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"
        variants={{
          normal: { scale: 1 },
          animate: { scale: [1, 1.08, 1], transition: { duration: 0.45, ease: 'easeInOut' } },
        }}
        style={{ transformOrigin: '12px 12px' }}
        initial="normal"
        animate={controls}
      />
      <motion.path
        d="M20 3v4M22 5h-4M4 17v2M5 18H3"
        variants={{
          normal: { opacity: 1 },
          animate: { opacity: [0.35, 1, 0.5, 1], transition: { duration: 0.5 } },
        }}
        initial="normal"
        animate={controls}
      />
    </svg>
  );
}

export function RefreshCwIcon({
  className,
  size = 15,
  strokeWidth = 1.75,
  animate,
  spinning = false,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <motion.svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', spinning && 'animate-spin', className)}
      variants={{
        normal: { rotate: 0 },
        animate: { rotate: 180, transition: { type: 'spring', stiffness: 260, damping: 18 } },
      }}
      initial="normal"
      animate={spinning ? undefined : controls}
      {...handlers}
    >
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </motion.svg>
  );
}

export function RotateCcwIcon({
  className,
  size = 16,
  strokeWidth = 2,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <motion.svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      variants={{
        normal: { rotate: 0 },
        animate: { rotate: -65, transition: { type: 'spring', stiffness: 280, damping: 16 } },
      }}
      initial="normal"
      animate={controls}
      {...handlers}
    >
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </motion.svg>
  );
}

export function DownloadIcon({
  className,
  size = 15,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      {...handlers}
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <motion.g
        variants={{
          normal: { y: 0 },
          animate: { y: [0, 2.2, 0], transition: { duration: 0.4, ease: 'easeOut' } },
        }}
        initial="normal"
        animate={controls}
      >
        <polyline points="7 10 12 15 17 10" />
        <line x1="12" x2="12" y1="15" y2="3" />
      </motion.g>
    </svg>
  );
}

export function ArrowRightIcon({
  className,
  size = 15,
  strokeWidth = 1.75,
  animate,
}: ShadcnIconProps) {
  const { controls, handlers } = useIconMotion(animate);
  return (
    <motion.svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
      variants={{
        normal: { x: 0 },
        animate: { x: [0, 2.5, 0], transition: { duration: 0.36, ease: 'easeOut' } },
      }}
      initial="normal"
      animate={controls}
      {...handlers}
    >
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </motion.svg>
  );
}
