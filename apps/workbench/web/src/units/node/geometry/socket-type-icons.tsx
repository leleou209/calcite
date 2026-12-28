/**
 * Node v2 · 端口槽位小方框内的语义类型 Logo（纯矢量 currentColor，零硬编码色值）。
 */
export function SocketTypeLogo({
  dataType,
  role,
  portId,
  isParamSocket,
  size = 11,
}: {
  dataType?: string;
  role?: string;
  portId?: string;
  isParamSocket?: boolean;
  size?: number;
}) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.75,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
    className: "calcite-socket-logo",
  };

  if (isParamSocket || dataType === "param" || portId?.startsWith("param:")) {
    // 微参滑块旋钮 Logo
    return (
      <svg {...common}>
        <line x1="2.5" y1="5.5" x2="13.5" y2="5.5" />
        <circle cx="6.2" cy="5.5" r="1.8" fill="currentColor" stroke="none" />
        <line x1="2.5" y1="10.5" x2="13.5" y2="10.5" />
        <circle cx="10.4" cy="10.5" r="1.8" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (role === "reject" || portId === "reject") {
    return (
      <svg {...common}>
        <path d="M5.5 5.5L2.8 8.2L5.5 10.9" />
        <path d="M3.2 8.2H10.2C11.9 8.2 13.2 9.4 13.2 11V12" />
      </svg>
    );
  }
  if (role === "error" || portId === "error") {
    return (
      <svg {...common}>
        <path d="M8 2.6L13.5 12.6H2.5L8 2.6Z" />
        <line x1="8" y1="6.4" x2="8" y2="9.2" />
        <circle cx="8" cy="11.1" r="0.7" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (portId === "pass") {
    return (
      <svg {...common}>
        <polyline points="3.2 8.4 6.6 11.6 12.8 4.8" />
      </svg>
    );
  }
  if (role === "route") {
    return (
      <svg {...common}>
        <circle cx="4" cy="8" r="1.4" />
        <path d="M5.6 8H8.6L12.5 4.8" />
        <path d="M8.6 8L12.5 11.2" />
      </svg>
    );
  }
  if (dataType === "image") {
    return (
      <svg {...common}>
        <rect x="2.2" y="3" width="11.6" height="10" rx="1.8" />
        <circle cx="5.7" cy="6.2" r="1.05" fill="currentColor" stroke="none" />
        <path d="M3.2 11.4L6.6 8.2L9.2 10.4L11 8.8L13 11.2" />
      </svg>
    );
  }
  if (dataType === "video") {
    return (
      <svg {...common}>
        <rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.8" />
        <polygon points="6.6,5.8 11,8 6.6,10.2" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (dataType === "audio") {
    return (
      <svg {...common}>
        <line x1="3" y1="6.8" x2="3" y2="9.2" />
        <line x1="6.3" y1="4.2" x2="6.3" y2="11.8" />
        <line x1="9.7" y1="5.5" x2="9.7" y2="10.5" />
        <line x1="13" y1="3.4" x2="13" y2="12.6" />
      </svg>
    );
  }
  if (dataType === "json") {
    return (
      <svg {...common}>
        <path d="M5.6 3.2C4.3 3.2 4 4 4 5V6.6C4 7.4 3.4 8 2.6 8C3.4 8 4 8.6 4 9.4V11C4 12 4.3 12.8 5.6 12.8" />
        <path d="M10.4 3.2C11.7 3.2 12 4 12 5V6.6C12 7.4 12.6 8 13.4 8C12.6 8 12 8.6 12 9.4V11C12 12 11.7 12.8 10.4 12.8" />
      </svg>
    );
  }
  if (dataType === "file" || dataType === "bundle") {
    return (
      <svg {...common}>
        <path d="M2.5 5.2C2.5 4.3 3.2 3.6 4.1 3.6H6.8L8.1 5H12C12.8 5 13.5 5.7 13.5 6.5V11.2C13.5 12 12.8 12.7 12 12.7H4.1C3.2 12.7 2.5 12 2.5 11.2V5.2Z" />
      </svg>
    );
  }
  if (dataType === "text" || dataType === "document") {
    return (
      <svg {...common}>
        <line x1="3.2" y1="4.6" x2="12.8" y2="4.6" />
        <line x1="3.2" y1="8" x2="11.2" y2="8" />
        <line x1="3.2" y1="11.4" x2="8.8" y2="11.4" />
      </svg>
    );
  }
  // 通用流向菱形插口 Logo
  return (
    <svg {...common}>
      <path d="M8 2.8L13.2 8L8 13.2L2.8 8L8 2.8Z" />
      <circle cx="8" cy="8" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}
