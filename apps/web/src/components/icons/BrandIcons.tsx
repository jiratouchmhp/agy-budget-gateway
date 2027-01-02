/**
 * Vector brand icons for the platform mark, Google Antigravity, GitHub Copilot,
 * and configured model families (Gemini, Claude, OpenAI, xAI, and partners).
 *
 * Vector paths sourced from MIT-licensed Lobe Icons / Javis603/token-monitor and
 * Apache-2.0-licensed homarr-labs/dashboard-icons (see THIRD_PARTY_NOTICES.md).
 * SVG gradient, mask, and filter IDs are scoped per-instance via React `useId()`
 * so rendering multiple logos on the same page never collides.
 */

import { useId } from 'react';
import { type ModelProvider } from '@agy/shared';
import { cn } from '../../utils/cn';

interface IconProps {
  size?: number;
  className?: string;
}

/** Cobalt-blue rounded squircle with converging multi-tool gateway glyph. */
export function PlatformLogo({ size = 22, className }: IconProps) {
  const uid = useId().replace(/:/g, '');
  const gradId = `aeg-grad-${uid}`;

  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={cn('shrink-0', className)}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient id={gradId} x1="2" y1="1" x2="22" y2="23" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3b82f6" />
          <stop offset="52%" stopColor="#155dfc" />
          <stop offset="100%" stopColor="#1447e6" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="22" height="22" rx="6" fill={`url(#${gradId})`} />
      <rect
        x="1.5"
        y="1.5"
        width="21"
        height="21"
        rx="5.5"
        fill="none"
        stroke="#ffffff"
        strokeOpacity="0.2"
        strokeWidth="1"
      />
      <circle cx="6.75" cy="8.25" r="1.7" fill="#ffffff" />
      <circle cx="6.75" cy="15.75" r="1.7" fill="#ffffff" />
      <path
        d="M8.45 8.25C10.95 8.25 11.45 12 13.85 12H17.35"
        fill="none"
        stroke="#ffffff"
        strokeWidth="2.05"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M8.45 15.75C10.95 15.75 11.45 12 13.85 12"
        fill="none"
        stroke="#ffffff"
        strokeWidth="2.05"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M15.05 9.35L17.75 12L15.05 14.65"
        fill="none"
        stroke="#ffffff"
        strokeWidth="2.05"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** GitHub Copilot monochrome glyph (inherits `currentColor`). */
export function GitHubCopilotLogo({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      className={cn('shrink-0', className)}
    >
      <path d="M19.245 5.364c1.322 1.36 1.877 3.216 2.11 5.817.622 0 1.2.135 1.592.654l.73.964c.21.278.323.61.323.955v2.62c0 .339-.173.669-.453.868C20.239 19.602 16.157 21.5 12 21.5c-4.6 0-9.205-2.583-11.547-4.258-.28-.2-.452-.53-.453-.868v-2.62c0-.345.113-.679.321-.956l.73-.963c.392-.517.974-.654 1.593-.654l.029-.297c.25-2.446.81-4.213 2.082-5.52 2.461-2.54 5.71-2.851 7.146-2.864h.198c1.436.013 4.685.323 7.146 2.864zm-7.244 4.328c-.284 0-.613.016-.962.05-.123.447-.305.85-.57 1.108-1.05 1.023-2.316 1.18-2.994 1.18-.638 0-1.306-.13-1.851-.464-.516.165-1.012.403-1.044.996a65.882 65.882 0 00-.063 2.884l-.002.48c-.002.563-.005 1.126-.013 1.69.002.326.204.63.51.765 2.482 1.102 4.83 1.657 6.99 1.657 2.156 0 4.504-.555 6.985-1.657a.854.854 0 00.51-.766c.03-1.682.006-3.372-.076-5.053-.031-.596-.528-.83-1.046-.996-.546.333-1.212.464-1.85.464-.677 0-1.942-.157-2.993-1.18-.266-.258-.447-.661-.57-1.108-.32-.032-.64-.049-.96-.05zm-2.525 4.013c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zm5 0c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zM7.635 5.087c-1.05.102-1.935.438-2.385.906-.975 1.037-.765 3.668-.21 4.224.405.394 1.17.657 1.995.657h.09c.649-.013 1.785-.176 2.73-1.11.435-.41.705-1.433.675-2.47-.03-.834-.27-1.52-.63-1.813-.39-.336-1.275-.482-2.265-.394zm6.465.394c-.36.292-.6.98-.63 1.813-.03 1.037.24 2.06.675 2.47.968.957 2.136 1.104 2.776 1.11h.044c.825 0 1.59-.263 1.995-.657.555-.556.765-3.187-.21-4.224-.45-.468-1.335-.804-2.385-.906-.99-.088-1.875.058-2.265.394zM12 7.615c-.24 0-.525.015-.84.044.03.16.045.336.06.526l-.001.159a2.94 2.94 0 01-.014.25c.225-.022.425-.027.612-.028h.366c.187 0 .387.006.612.028-.015-.146-.015-.277-.015-.409.015-.19.03-.365.06-.526a9.29 9.29 0 00-.84-.044z" />
    </svg>
  );
}

/** Official multi-color Google Antigravity A-arch vector mark. */
export function AntigravityLogo({ size = 22, className }: IconProps) {
  const uid = useId().replace(/:/g, '');
  const m0 = `agy-m0-${uid}`;
  const f1 = `agy-f1-${uid}`;
  const f2 = `agy-f2-${uid}`;
  const f3 = `agy-f3-${uid}`;
  const f4 = `agy-f4-${uid}`;
  const f5 = `agy-f5-${uid}`;
  const f6 = `agy-f6-${uid}`;
  const f7 = `agy-f7-${uid}`;
  const f8 = `agy-f8-${uid}`;
  const f9 = `agy-f9-${uid}`;
  const f10 = `agy-f10-${uid}`;
  const f11 = `agy-f11-${uid}`;

  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={cn('shrink-0', className)}
      xmlns="http://www.w3.org/2000/svg"
    >
      <title>Antigravity</title>
      <mask id={m0} height="23" maskUnits="userSpaceOnUse" width="24" x="0" y="1">
        <path
          d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z"
          fill="#fff"
        />
      </mask>
      <g mask={`url(#${m0})`}>
        <g filter={`url(#${f1})`}>
          <path
            d="M-1.018-3.992c-.408 3.591 2.686 6.89 6.91 7.37 4.225.48 7.98-2.043 8.387-5.633.408-3.59-2.686-6.89-6.91-7.37-4.225-.479-7.98 2.043-8.387 5.633z"
            fill="#FFE432"
          />
        </g>
        <g filter={`url(#${f2})`}>
          <path
            d="M15.269 7.747c1.058 4.557 5.691 7.374 10.348 6.293 4.657-1.082 7.575-5.653 6.516-10.21-1.058-4.556-5.691-7.374-10.348-6.292-4.657 1.082-7.575 5.653-6.516 10.21z"
            fill="#FC413D"
          />
        </g>
        <g filter={`url(#${f3})`}>
          <path
            d="M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z"
            fill="#00B95C"
          />
        </g>
        <g filter={`url(#${f4})`}>
          <path
            d="M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z"
            fill="#00B95C"
          />
        </g>
        <g filter={`url(#${f5})`}>
          <path
            d="M-7.608 14.703c3.352 3.424 9.126 3.208 12.896-.483 3.77-3.69 4.108-9.459.756-12.883C2.69-2.087-3.083-1.871-6.853 1.82c-3.77 3.69-4.108 9.458-.755 12.883z"
            fill="#00B95C"
          />
        </g>
        <g filter={`url(#${f6})`}>
          <path
            d="M9.932 27.617c1.04 4.482 5.384 7.303 9.7 6.3 4.316-1.002 6.971-5.448 5.93-9.93-1.04-4.483-5.384-7.304-9.7-6.301-4.316 1.002-6.971 5.448-5.93 9.93z"
            fill="#3186FF"
          />
        </g>
        <g filter={`url(#${f7})`}>
          <path
            d="M2.572-8.185C.392-3.329 2.778 2.472 7.9 4.771c5.122 2.3 11.042.227 13.222-4.63 2.18-4.855-.205-10.656-5.327-12.955-5.122-2.3-11.042-.227-13.222 4.63z"
            fill="#FBBC04"
          />
        </g>
        <g filter={`url(#${f8})`}>
          <path
            d="M-3.267 38.686c-5.277-2.072 3.742-19.117 5.984-24.83 2.243-5.712 8.34-8.664 13.616-6.592 5.278 2.071 11.533 13.482 9.29 19.195-2.242 5.713-23.613 14.298-28.89 12.227z"
            fill="#3186FF"
          />
        </g>
        <g filter={`url(#${f9})`}>
          <path
            d="M28.71 17.471c-1.413 1.649-5.1.808-8.236-1.878-3.135-2.687-4.531-6.201-3.118-7.85 1.412-1.649 5.1-.808 8.235 1.878s4.532 6.2 3.119 7.85z"
            fill="#749BFF"
          />
        </g>
        <g filter={`url(#${f10})`}>
          <path
            d="M18.163 9.077c5.81 3.93 12.502 4.19 14.946.577 2.443-3.612-.287-9.727-6.098-13.658-5.81-3.931-12.502-4.19-14.946-.577-2.443 3.612.287 9.727 6.098 13.658z"
            fill="#FC413D"
          />
        </g>
        <g filter={`url(#${f11})`}>
          <path
            d="M-.915 2.684c-1.44 3.473-.97 6.967 1.05 7.804 2.02.837 4.824-1.3 6.264-4.772 1.44-3.473.97-6.967-1.05-7.804-2.02-.837-4.824 1.3-6.264 4.772z"
            fill="#FFEE48"
          />
        </g>
      </g>
      <defs>
        <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="17.587" id={f1} width="19.838" x="-3.288" y="-11.917">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
          <feGaussianBlur stdDeviation="1.117" />
        </filter>
        <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="38.565" id={f2} width="38.9" x="4.251" y="-13.493">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
          <feGaussianBlur stdDeviation="5.4" />
        </filter>
        <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="36.517" id={f3} width="40.955" x="-21.889" y="-10.592">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
          <feGaussianBlur stdDeviation="4.591" />
        </filter>
        <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="36.517" id={f4} width="40.955" x="-21.889" y="-10.592">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
          <feGaussianBlur stdDeviation="4.591" />
        </filter>
        <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="36.595" id={f5} width="36.632" x="-19.099" y="-10.278">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
          <feGaussianBlur stdDeviation="4.591" />
        </filter>
        <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="34.087" id={f6} width="33.533" x=".981" y="8.758">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
          <feGaussianBlur stdDeviation="4.363" />
        </filter>
        <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="35.276" id={f7} width="35.978" x="-6.143" y="-21.659">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
          <feGaussianBlur stdDeviation="3.954" />
        </filter>
        <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="46.523" id={f8} width="45.114" x="-11.96" y="-.46">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
          <feGaussianBlur stdDeviation="3.531" />
        </filter>
        <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="24.054" id={f9} width="25.094" x="10.485" y=".58">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
          <feGaussianBlur stdDeviation="3.159" />
        </filter>
        <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="30.007" id={f10} width="33.508" x="5.833" y="-12.467">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
          <feGaussianBlur stdDeviation="2.669" />
        </filter>
        <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="26.151" id={f11} width="22.194" x="-8.355" y="-8.876">
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
          <feGaussianBlur stdDeviation="3.303" />
        </filter>
      </defs>
    </svg>
  );
}

/** Official Google Gemini 4-point sparkle icon. */
export function GeminiIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      className={cn('shrink-0', className)}
    >
      <path d="M20.616 10.835a14.147 14.147 0 0 1 -4.45 -3.001 14.111 14.111 0 0 1 -3.678 -6.452 .503 .503 0 0 0 -.975 0 14.134 14.134 0 0 1 -3.679 6.452 14.155 14.155 0 0 1 -4.45 3.001c-.65.28-1.318.505-2.002.678a.502 .502 0 0 0 0 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 0 1 4.45 3.001 14.112 14.112 0 0 1 3.679 6.453 .502 .502 0 0 0 .975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 0 1 3.001 -4.45 14.113 14.113 0 0 1 6.453 -3.678 .503 .503 0 0 0 0 -.975 13.245 13.245 0 0 1 -2.003 -.678z" />
    </svg>
  );
}

/** Official Anthropic Claude starburst icon. */
export function ClaudeIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      className={cn('shrink-0', className)}
    >
      <path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" />
    </svg>
  );
}

/** Official OpenAI blossom mark. */
export function OpenAiIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      className={cn('shrink-0', className)}
    >
      <path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" />
    </svg>
  );
}

/** Official xAI Grok slash mark. */
export function GrokIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      className={cn('shrink-0', className)}
    >
      <path d="M6.469 8.776L16.512 23h-4.464L2.005 8.776H6.47zm-.004 7.9l2.233 3.164L6.467 23H2l4.465-6.324zM22 2.582V23h-3.659V7.764L22 2.582zM22 1l-9.952 14.095-2.233-3.163L17.533 1H22z" />
    </svg>
  );
}

/** Clean geometric vector mark for Meta / Llama models. */
export function MetaIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <path d="M18.178 8c5.096 0 5.096 8 0 8-5.095 0-7.133-8-12.739-8-4.585 0-4.585 8 0 8 5.606 0 7.644-8 12.74-8z" />
    </svg>
  );
}

/** Clean geometric vector mark for Mistral AI models. */
export function MistralIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      className={cn('shrink-0', className)}
    >
      <path d="M3 4h4v4H3V4zm14 0h4v4h-4V4zM3 8h8v4H3V8zm10 0h8v4h-8V8zM3 12h18v4H3v-4zm0 4h4v4H3v-4zm7 0h4v4h-4v-4zm7 0h4v4h-4v-4z" />
    </svg>
  );
}

/** Clean geometric vector mark for DeepSeek models. */
export function DeepSeekIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M15.8 8.2l-2.4 6.2-6.2 2.4 2.4-6.2 6.2-2.4z" />
    </svg>
  );
}

/** Clean geometric vector mark for Azure OpenAI endpoints. */
export function AzureIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <path d="M13 3L4 19h5l2.5-4.5L15 19h5L13 3z" />
      <path d="M9.5 14.5h6" />
    </svg>
  );
}

/** Clean geometric vector mark for Custom OpenAI-compatible endpoints. */
export function CustomEndpointIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <rect x="3" y="4" width="18" height="6" rx="1.5" />
      <rect x="3" y="14" width="18" height="6" rx="1.5" />
      <circle cx="7" cy="7" r="1" fill="currentColor" />
      <circle cx="7" cy="17" r="1" fill="currentColor" />
    </svg>
  );
}

/** Clean geometric vector mark for Qwen models. */
export function QwenIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <polygon points="12 3 20 7.5 20 16.5 12 21 4 16.5 4 7.5 12 3" />
      <circle cx="12" cy="12" r="3" />
      <path d="M14.5 14.5L18 18" />
    </svg>
  );
}

/** Clean geometric vector mark for AWS Bedrock endpoints. */
export function BedrockIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <path d="M12 3l8 4.5-8 4.5-8-4.5L12 3z" />
      <path d="M4 12l8 4.5 8-4.5" />
      <path d="M4 16.5L12 21l8-4.5" />
    </svg>
  );
}

/** Clean geometric vector mark for Groq inference endpoints. */
export function GroqIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" />
    </svg>
  );
}

/** Clean geometric vector mark for Together AI endpoints. */
export function TogetherIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <circle cx="9" cy="12" r="5" />
      <circle cx="15" cy="12" r="5" />
    </svg>
  );
}

/** Clean geometric vector mark for OpenRouter endpoints. */
export function OpenRouterIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <circle cx="5" cy="12" r="2.2" />
      <circle cx="19" cy="6" r="2.2" />
      <circle cx="19" cy="18" r="2.2" />
      <path d="M7.2 11.2L16.8 6.8" />
      <path d="M7.2 12.8L16.8 17.2" />
    </svg>
  );
}

/** Clean geometric vector mark for AI21 Labs models. */
export function Ai21Icon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <path d="M4 18L10 6l6 12" />
      <path d="M6.5 14h7" />
      <path d="M19 6v12" />
    </svg>
  );
}

/** Clean geometric vector mark for Zhipu AI (GLM) models. */
export function ZaiIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <path d="M5 6h14L5 18h14" />
    </svg>
  );
}

/** Clean geometric vector mark for Writer (Palmyra) models. */
export function WriterIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <path d="M4 6l3.5 12L12 8l4.5 10L20 6" />
    </svg>
  );
}

/** Clean geometric vector mark for Moonshot (Kimi) models. */
export function MoonshotIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z" />
    </svg>
  );
}

/** Clean geometric vector mark for MiniMax models. */
export function MiniMaxIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <path d="M4 18V7l5 6 3-4 3 4 5-6v11" />
    </svg>
  );
}

/** Clean geometric vector mark for dynamically discovered Vertex AI Model Garden partners. */
export function VertexPartnerIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', className)}
    >
      <polygon points="12 2.5 20 7 20 17 12 21.5 4 17 4 7 12 2.5" />
      <circle cx="12" cy="12" r="2.5" fill="currentColor" />
    </svg>
  );
}

const KNOWN_MODEL_PROVIDERS: ReadonlySet<ModelProvider> = new Set<ModelProvider>([
  'google',
  'anthropic',
  'openai',
  'xai',
  'meta',
  'mistral',
  'deepseek',
  'azure_openai',
  'custom_openai',
  'qwen',
  'aws_bedrock',
  'groq',
  'together',
  'openrouter',
  'ai21',
  'zai',
  'writer',
  'moonshot',
  'minimax',
  'vertex_partner',
]);

const PUBLISHER_PROVIDER_ALIASES: Record<string, ModelProvider> = {
  mistralai: 'mistral',
  'deepseek-ai': 'deepseek',
  'zai-org': 'zai',
  moonshotai: 'moonshot',
  minimaxai: 'minimax',
};

export function inferVendorFromModel(
  modelId?: string | null,
  provider?: ModelProvider | string | null,
): ModelProvider {
  const rawProvider = (provider ?? '').trim().toLowerCase();
  if (rawProvider) {
    const aliased = PUBLISHER_PROVIDER_ALIASES[rawProvider] ?? rawProvider;
    if (KNOWN_MODEL_PROVIDERS.has(aliased as ModelProvider)) {
      return aliased as ModelProvider;
    }
  }
  const lower = (modelId ?? '').toLowerCase();
  if (lower.includes('bedrock')) {
    return 'aws_bedrock';
  }
  if (lower.includes('qwen')) {
    return 'qwen';
  }
  if (lower.includes('groq')) {
    return 'groq';
  }
  if (lower.includes('together')) {
    return 'together';
  }
  if (lower.includes('openrouter')) {
    return 'openrouter';
  }
  if (lower.includes('claude') || lower.includes('opus') || lower.includes('sonnet') || lower.includes('haiku') || lower.includes('fable')) {
    return 'anthropic';
  }
  if (lower.includes('azure')) {
    return 'azure_openai';
  }
  if (/(^|[-_/.:])(chatgpt|gpt|codex)(?=\d|[-_/.:]|$)|(^|[-_/.:])o[134](?=[-_/.:]|$)/.test(lower)) {
    return 'openai';
  }
  if (lower.includes('grok')) {
    return 'xai';
  }
  if (lower.includes('llama') || lower.includes('meta')) {
    return 'meta';
  }
  if (lower.includes('mistral') || lower.includes('codestral') || lower.includes('mixtral')) {
    return 'mistral';
  }
  if (lower.includes('deepseek')) {
    return 'deepseek';
  }
  if (lower.includes('jamba') || lower.includes('ai21')) {
    return 'ai21';
  }
  if (lower.includes('glm') || lower.includes('zai')) {
    return 'zai';
  }
  if (lower.includes('palmyra') || lower.includes('writer')) {
    return 'writer';
  }
  if (lower.includes('kimi') || lower.includes('moonshot')) {
    return 'moonshot';
  }
  if (lower.includes('minimax')) {
    return 'minimax';
  }
  if (rawProvider && rawProvider !== 'google') {
    return 'vertex_partner';
  }
  return 'google';
}

export function ModelVendorIcon({
  modelId,
  provider,
  size = 15,
  withChip = false,
  className,
}: {
  modelId?: string | null;
  provider?: ModelProvider | string | null;
  size?: number;
  withChip?: boolean;
  className?: string;
}) {
  const resolved = inferVendorFromModel(modelId, provider);

  const colorMap: Record<ModelProvider, { text: string; bg: string }> = {
    google: { text: 'text-[#3186ff] dark:text-[#60a5fa]', bg: 'bg-well' },
    anthropic: { text: 'text-[#d97757] dark:text-[#f09a7e]', bg: 'bg-well' },
    openai: { text: 'text-ink', bg: 'bg-well' },
    xai: { text: 'text-ink', bg: 'bg-well' },
    meta: { text: 'text-[#0082fb] dark:text-[#60a5fa]', bg: 'bg-well' },
    mistral: { text: 'text-[#ea580c] dark:text-[#fb923c]', bg: 'bg-well' },
    deepseek: { text: 'text-[#2563eb] dark:text-[#60a5fa]', bg: 'bg-well' },
    azure_openai: { text: 'text-[#0078d4] dark:text-[#38bdf8]', bg: 'bg-well' },
    custom_openai: { text: 'text-mid', bg: 'bg-well' },
    qwen: { text: 'text-[#615ced] dark:text-[#a5b4fc]', bg: 'bg-well' },
    aws_bedrock: { text: 'text-[#d97706] dark:text-[#fbbf24]', bg: 'bg-well' },
    groq: { text: 'text-[#f55036] dark:text-[#fb923c]', bg: 'bg-well' },
    together: { text: 'text-[#0284c7] dark:text-[#38bdf8]', bg: 'bg-well' },
    openrouter: { text: 'text-[#64748b] dark:text-[#cbd5e1]', bg: 'bg-well' },
    ai21: { text: 'text-[#7c3aed] dark:text-[#c4b5fd]', bg: 'bg-well' },
    zai: { text: 'text-[#0ea5e9] dark:text-[#38bdf8]', bg: 'bg-well' },
    writer: { text: 'text-[#4f46e5] dark:text-[#a5b4fc]', bg: 'bg-well' },
    moonshot: { text: 'text-[#0f766e] dark:text-[#2dd4bf]', bg: 'bg-well' },
    minimax: { text: 'text-[#e11d48] dark:text-[#fda4af]', bg: 'bg-well' },
    vertex_partner: { text: 'text-plot', bg: 'bg-well' },
  };
  const palette = colorMap[resolved] ?? colorMap.vertex_partner;

  const icon =
    resolved === 'anthropic' ? (
      <ClaudeIcon size={size} className={palette.text} />
    ) : resolved === 'openai' ? (
      <OpenAiIcon size={size} className={palette.text} />
    ) : resolved === 'xai' ? (
      <GrokIcon size={size} className={palette.text} />
    ) : resolved === 'meta' ? (
      <MetaIcon size={size} className={palette.text} />
    ) : resolved === 'mistral' ? (
      <MistralIcon size={size} className={palette.text} />
    ) : resolved === 'deepseek' ? (
      <DeepSeekIcon size={size} className={palette.text} />
    ) : resolved === 'azure_openai' ? (
      <AzureIcon size={size} className={palette.text} />
    ) : resolved === 'custom_openai' ? (
      <CustomEndpointIcon size={size} className={palette.text} />
    ) : resolved === 'qwen' ? (
      <QwenIcon size={size} className={palette.text} />
    ) : resolved === 'aws_bedrock' ? (
      <BedrockIcon size={size} className={palette.text} />
    ) : resolved === 'groq' ? (
      <GroqIcon size={size} className={palette.text} />
    ) : resolved === 'together' ? (
      <TogetherIcon size={size} className={palette.text} />
    ) : resolved === 'openrouter' ? (
      <OpenRouterIcon size={size} className={palette.text} />
    ) : resolved === 'ai21' ? (
      <Ai21Icon size={size} className={palette.text} />
    ) : resolved === 'zai' ? (
      <ZaiIcon size={size} className={palette.text} />
    ) : resolved === 'writer' ? (
      <WriterIcon size={size} className={palette.text} />
    ) : resolved === 'moonshot' ? (
      <MoonshotIcon size={size} className={palette.text} />
    ) : resolved === 'minimax' ? (
      <MiniMaxIcon size={size} className={palette.text} />
    ) : resolved === 'vertex_partner' ? (
      <VertexPartnerIcon size={size} className={palette.text} />
    ) : (
      <GeminiIcon size={size} className={palette.text} />
    );

  if (!withChip) {
    return <span className={cn('inline-flex items-center justify-center', className)}>{icon}</span>;
  }

  return (
    <span
      className={cn(
        'inline-flex items-center justify-center rounded-md',
        palette.bg,
        className,
      )}
      style={{ width: size + 10, height: size + 10 }}
    >
      {icon}
    </span>
  );
}
