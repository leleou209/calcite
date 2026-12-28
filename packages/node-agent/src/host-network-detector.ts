/**
 * @calcite/node-agent —— 宿主机活跃 TUN 虚拟网卡冲突探测（零外部依赖）。
 *
 * 识别 Windows / macOS / Linux 上的活跃代理 TUN 适配器（如 v2rayN TUN / sing-tun /
 * Wintun / Clash Meta / Mihomo / Tailscale / WireGuard），供方解石内置订阅隧道执行
 * 「检测到本机 TUN 自动退让」，避免双层套娃代理、UDP 丢包与 Fake-IP 冲突。
 */
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import type { HostTunSnapshot } from "@calcite/contract";

const EXPLICIT_TUN_NAME_RE =
  /(?:^|[\s_-])(wintun|sing[-_\s]?tun|clash|mihomo|meta[-_\s]?tun|v2rayn?|xray|nekobox|flclash|hiddify|nekoray|shadowrocket|surge|loon|quantumult|wireguard|tailscale)(?:$|[\s_-]|\d)/i;

const GENERIC_TUN_NAME_RE = /^(?:tun|utun|tap|wg)\d+$/i;

/** 明确排除宿主虚拟交换机 / 容器网桥（如 Windows WSL / Hyper-V / Docker / VMware），避免 172.18.x.x 误报为代理 TUN。 */
const NON_PROXY_VIRTUAL_SWITCH_RE =
  /(?:vethernet|hyper-v|wsl|docker|podman|vmware|virtualbox|vboxnet|virbr|br-[0-9a-f]+|veth|loopback)/i;

function isFakeIpOrTunCidr(ip: string): boolean {
  // RFC 2544 Fake-IP 段（198.18.0.0/15，Clash / Mihomo / sing-box / v2rayN 常用）
  if (/^198\.(18|19)\.\d{1,3}\.\d{1,3}$/.test(ip)) return true;
  // sing-box / v2rayN / Clash 常见 TUN 接口地址段（172.19.0.x / 172.18.0.x）
  if (/^172\.(18|19)\.\d{1,3}\.\d{1,3}$/.test(ip)) return true;
  return false;
}

function isUsableNonLinkLocalAddress(info: NetworkInterfaceInfo): boolean {
  if (info.internal) return false;
  const addr = info.address.trim();
  if (!addr) return false;
  if (info.family === "IPv4") {
    // 排除 APIPA（169.254.x.x）和回环
    if (addr.startsWith("169.254.") || addr.startsWith("127.")) return false;
    return true;
  }
  // IPv6 排除 link-local fe80::
  if (/^fe80:/i.test(addr) || addr === "::1") return false;
  return true;
}

/**
 * 纯函数判定：某个网卡及其地址列表是否代表一个活跃的代理 TUN 接口。
 * 避免 macOS 默认系统 `utun0`/`utun1`（仅含 `fe80::` link-local）误报。
 */
export function isTunInterfaceCandidate(
  name: string,
  entries: readonly NetworkInterfaceInfo[] | undefined,
): { matched: boolean; reason?: string } {
  if (!entries || entries.length === 0) return { matched: false };
  if (NON_PROXY_VIRTUAL_SWITCH_RE.test(name)) return { matched: false };
  const usable = entries.filter(isUsableNonLinkLocalAddress);
  if (usable.length === 0) return { matched: false };

  const ipv4s = usable.filter((e) => e.family === "IPv4").map((e) => e.address);

  if (EXPLICIT_TUN_NAME_RE.test(name)) {
    return {
      matched: true,
      reason: ipv4s.length > 0 ? `${name} (${ipv4s[0]})` : name,
    };
  }

  const fakeIpMatch = ipv4s.find(isFakeIpOrTunCidr);
  if (fakeIpMatch) {
    return {
      matched: true,
      reason: `${name} (${fakeIpMatch})`,
    };
  }

  if (GENERIC_TUN_NAME_RE.test(name)) {
    // 通用 tun/utun/wg 仅在具备非 link-local IPv4 地址时计为活跃 TUN
    if (ipv4s.length > 0) {
      return {
        matched: true,
        reason: `${name} (${ipv4s[0]})`,
      };
    }
  }

  return { matched: false };
}

export function detectHostTun(options?: {
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  now?: () => number;
}): HostTunSnapshot {
  const detectedAt = options?.now?.() ?? Date.now();
  const ifaces = options?.interfaces ?? networkInterfaces();
  const matchedNames: string[] = [];
  const reasons: string[] = [];

  for (const [name, list] of Object.entries(ifaces)) {
    const verdict = isTunInterfaceCandidate(name, list);
    if (verdict.matched) {
      matchedNames.push(name);
      if (verdict.reason) reasons.push(verdict.reason);
    }
  }

  const active = matchedNames.length > 0;
  return {
    active,
    interfaces: matchedNames,
    detectedAt,
    ...(active
      ? { detail: `检测到活跃本机 TUN 网卡：${reasons.join("、")}` }
      : {}),
  };
}
