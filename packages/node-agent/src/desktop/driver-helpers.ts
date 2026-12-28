/**
 * @calcite/node-agent/desktop —— 常驻温热 PowerShell Worker 协议常量、脚本拼装与流句柄辅助函数。
 * 拆自 `desktop-driver.ts`（U12 Stage 6 保行为模块化）。
 */
import { WIN32_NATIVE_CS_CORE } from "./win32-native-cs-core.ts";
import { WIN32_NATIVE_CS_CAPTURE } from "./win32-native-cs-capture.ts";

export interface WorkerRequest {
  id: number;
  op: string;
  mutating?: boolean;
  params?: Record<string, unknown>;
}

export interface WorkerResponse {
  id: number;
  ok: boolean;
  data?: unknown;
  error?: string;
  failsafe?: string;
}

export const READY_MARKER = "__CALCITE_DESKTOP_READY__";
export const RESULT_PREFIX = "__CALCITE_DESKTOP_RES__";
export const WORKER_TIMEOUT_MS = 25_000;

const POWERSHELL_PREFIX = String.raw`$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$calciteRefs = @(
  [System.Drawing.Bitmap].Assembly.Location,
  [System.Windows.Forms.Screen].Assembly.Location,
  [System.Windows.Rect].Assembly.Location,
  [System.Windows.Automation.AutomationElement].Assembly.Location,
  [System.Windows.Automation.ControlType].Assembly.Location,
  [System.Diagnostics.Process].Assembly.Location
) | Select-Object -Unique

$calciteCs = @'`;

const POWERSHELL_SUFFIX = String.raw`'@

Add-Type -TypeDefinition $calciteCs -ReferencedAssemblies $calciteRefs

function Invoke-CalciteDesktopCmd([string]$b64) {
  $reqId = 0
  try {
    $raw = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))
    $req = $raw | ConvertFrom-Json
    $reqId = [int]$req.id
    $op = [string]$req.op
    $mutating = [bool]$req.mutating
    $p = $req.params

    if ($mutating) {
      $fs = [CalciteDesktopNative]::CheckFailsafe()
      if ($null -ne $fs -and $fs -ne "") {
        $resp = @{ id = $reqId; ok = $false; failsafe = $fs; error = "Failsafe triggered: $fs" }
        Write-Output ("__CALCITE_DESKTOP_RES__" + ($resp | ConvertTo-Json -Compress -Depth 6))
        return
      }
    }

    $data = $null
    switch ($op) {
      'listWindows' {
        $data = [CalciteDesktopNative]::ListWindows()
      }
      'getUiTree' {
        $wt = if ($p -and $p.windowTitle) { [string]$p.windowTitle } else { '' }
        $me = if ($p -and $p.maxElements) { [int]$p.maxElements } else { 100 }
        $md = if ($p -and $p.maxDepth) { [int]$p.maxDepth } else { 5 }
        $data = [CalciteDesktopNative]::GetUiTree($wt, $me, $md)
      }
      'screenshot' {
        $wt = if ($p -and $p.windowTitle) { [string]$p.windowTitle } else { '' }
        $data = [CalciteDesktopNative]::CaptureScreenshot($wt)
      }
      'screenshotEx' {
        $wt = if ($p -and $p.windowTitle) { [string]$p.windowTitle } else { '' }
        $bg = if ($p -and ($null -ne $p.preferBackgroundCapture)) { [bool]$p.preferBackgroundCapture } else { $true }
        $strict = if ($p -and ($null -ne $p.strictWindow)) { [bool]$p.strictWindow } else { ($wt -ne '') }
        $data = [CalciteDesktopNative]::CaptureScreenshotEx($wt, $bg, $strict)
      }
      'captureRegion' {
        $wt = if ($p -and $p.windowTitle) { [string]$p.windowTitle } else { '' }
        $rx = [int]$p.x
        $ry = [int]$p.y
        $rw = [int]$p.width
        $rh = [int]$p.height
        $zm = if ($p -and $p.zoom) { [double]$p.zoom } else { 2.0 }
        $strict = if ($p -and ($null -ne $p.strictWindow)) { [bool]$p.strictWindow } else { ($wt -ne '') }
        $data = [CalciteDesktopNative]::CaptureRegion($wt, $rx, $ry, $rw, $rh, $zm, $strict)
      }
      'waitForVisualStability' {
        $wt = if ($p -and $p.windowTitle) { [string]$p.windowTitle } else { '' }
        $strict = if ($p -and ($null -ne $p.strictWindow)) { [bool]$p.strictWindow } else { ($wt -ne '') }
        [int[]]$baseGrid = $null
        if ($p -and $p.baselineGrid) {
          $baseGrid = @($p.baselineGrid | ForEach-Object { [int]$_ })
        }
        $initDelay = if ($p -and ($null -ne $p.initialDelayMs)) { [int]$p.initialDelayMs } else { 100 }
        $pollMs = if ($p -and ($null -ne $p.pollIntervalMs)) { [int]$p.pollIntervalMs } else { 150 }
        $reqSt = if ($p -and ($null -ne $p.stableFramesRequired)) { [int]$p.stableFramesRequired } else { 3 }
        $minStMs = if ($p -and ($null -ne $p.minStableDurationMs)) { [int]$p.minStableDurationMs } else { 300 }
        $tOut = if ($p -and ($null -ne $p.timeoutMs)) { [int]$p.timeoutMs } else { 3000 }
        $reqCh = if ($p -and ($null -ne $p.requireChangeFirst)) { [bool]$p.requireChangeFirst } else { $false }
        $minRatio = if ($p -and ($null -ne $p.minChangeRatio)) { [double]$p.minChangeRatio } else { 0.002 }
        $data = [CalciteDesktopNative]::WaitForVisualStability($wt, $strict, $baseGrid, $initDelay, $pollMs, $reqSt, $minStMs, $tOut, $reqCh, $minRatio)
      }
      'invokeElement' {
        $wt = if ($p -and $p.windowTitle) { [string]$p.windowTitle } else { '' }
        $nm = if ($p -and $p.name) { [string]$p.name } else { '' }
        $aid = if ($p -and $p.automationId) { [string]$p.automationId } else { '' }
        $ct = if ($p -and $p.controlType) { [string]$p.controlType } else { '' }
        $act = if ($p -and $p.action) { [string]$p.action } else { 'invoke' }
        $val = if ($p -and ($null -ne $p.value)) { [string]$p.value } else { '' }
        $data = [CalciteDesktopNative]::InvokeElement($wt, $nm, $aid, $ct, $act, $val)
      }
      'getCursorPosition' {
        $data = [CalciteDesktopNative]::GetCursorPosition()
      }
      'focusWindow' {
        $q = if ($p -and $p.query) { [string]$p.query } else { '' }
        $data = [CalciteDesktopNative]::FocusWindow($q)
      }
      'click' {
        $x = [int]$p.x
        $y = [int]$p.y
        $btn = if ($p.button) { [string]$p.button } else { 'left' }
        $clicks = if ($p.clicks) { [int]$p.clicks } else { 1 }
        [CalciteDesktopNative]::Click($x, $y, $btn, $clicks)
        $data = @{ ok = $true }
      }
      'drag' {
        $dur = if ($p.durationMs) { [int]$p.durationMs } else { 250 }
        [CalciteDesktopNative]::Drag([int]$p.fromX, [int]$p.fromY, [int]$p.toX, [int]$p.toY, $dur)
        $data = @{ ok = $true }
      }
      'typeText' {
        $txt = if ($null -ne $p.text) { [string]$p.text } else { '' }
        [CalciteDesktopNative]::TypeText($txt)
        $data = @{ ok = $true }
      }
      'hotkey' {
        $keys = @($p.keys | ForEach-Object { [string]$_ })
        [CalciteDesktopNative]::SendHotkey($keys)
        $data = @{ ok = $true }
      }
      'scroll' {
        $hasPos = ($null -ne $p.x) -and ($null -ne $p.y)
        $sx = if ($hasPos) { [int]$p.x } else { 0 }
        $sy = if ($hasPos) { [int]$p.y } else { 0 }
        [CalciteDesktopNative]::Scroll([int]$p.delta, $hasPos, $sx, $sy)
        $data = @{ ok = $true }
      }
      'launchApp' {
        $target = [string]$p.target
        $argList = @()
        if ($p.args) { $argList = @($p.args | ForEach-Object { [string]$_ }) }
        $proc = if ($argList.Count -gt 0) {
          Start-Process -FilePath $target -ArgumentList $argList -PassThru
        } else {
          Start-Process -FilePath $target -PassThru
        }
        $data = @{ ok = $true; pid = [int]$proc.Id }
      }
      'clipboardRead' {
        $data = @{ text = [CalciteDesktopNative]::ClipboardRead() }
      }
      'clipboardWrite' {
        $txt = if ($null -ne $p.text) { [string]$p.text } else { '' }
        [CalciteDesktopNative]::ClipboardWrite($txt)
        $data = @{ ok = $true }
      }
      default {
        throw "Unknown desktop op: $op"
      }
    }

    $resp = @{ id = $reqId; ok = $true; data = $data }
    Write-Output ("__CALCITE_DESKTOP_RES__" + ($resp | ConvertTo-Json -Compress -Depth 8))
  } catch {
    $errMsg = $_.Exception.Message
    $resp = @{ id = $reqId; ok = $false; error = $errMsg }
    Write-Output ("__CALCITE_DESKTOP_RES__" + ($resp | ConvertTo-Json -Compress -Depth 4))
  }
}

Write-Output "__CALCITE_DESKTOP_READY__"`;

export const POWERSHELL_BOOTSTRAP = [
  POWERSHELL_PREFIX,
  WIN32_NATIVE_CS_CORE,
  WIN32_NATIVE_CS_CAPTURE,
  POWERSHELL_SUFFIX,
].join("\n");

export function unrefStream(stream: unknown): void {
  if (stream && typeof (stream as { unref?: () => void }).unref === "function") {
    (stream as { unref: () => void }).unref();
  }
}

export function refStream(stream: unknown): void {
  if (stream && typeof (stream as { ref?: () => void }).ref === "function") {
    (stream as { ref: () => void }).ref();
  }
}
