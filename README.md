# @local/gpu-temp

在 Harness Web UI 的输入框下方（composer dock）显示 NVIDIA 显卡温度。

- Host 半：每 5 s 调 `nvidia-smi`，缓存 die 温度/显存温度/显存用量/SM 时钟/功耗/链路，
  通过只读路由 `/gpu-temp/state` 提供给页面；
- Client 半：**默认只显示最热那张的温度数字**（如 `94°C`，多卡时带 `+3`）；
  **点击**弹出一个固定定位的小窗，列出每张卡的温度/显存温度/显存用量/时钟/功耗/链路，
  弹窗不参与布局、不会挤压旁边的内容；点外面或 Esc 关闭。
  ≥80°C 变黄、≥90°C 变红。
- 弹窗里还能调**主板风扇曲线**：显示当前转速/占空比，输入曲线或点预设
  （静音/均衡/全速）。Linux 走 `gpu-fan-control` 守护进程，Windows 走
  LibreHardwareMonitor 的 Web Server，两个平台的面板和曲线格式一致。

安装：由 profile 的 `package.json` `dsh.profile.bundles` 引入（由 Plugins 面板的
「添加插件」或 `plugin_manager` 完成）；重启 `dsh web` 生效。

## Windows 适配

上游版本只在 Linux 下用过，这里做了以下适配，`process.platform` 决定行为：

| 项目 | Linux | Windows |
|---|---|---|
| 找 `nvidia-smi` | `PATH` | 先找 `%ProgramFiles%\NVIDIA Corporation\NVSMI\nvidia-smi.exe`、`%SystemRoot%\System32\nvidia-smi.exe`，再退回 `PATH` |
| 子进程控制台窗口 | — | `windowsHide: true`，每 5 秒轮询不会闪黑框 |
| 超时判定 | 看 `error.code` | Node 的超时是 kill 而不是 errno，改为看 `error.killed` |
| 风扇后端 | `hwmon` + Unix socket 守护进程 | LibreHardwareMonitor 的 HTTP 控制接口 |
| 风扇读数 | `fanN_input`（RPM）+ `pwmN` | LHM 的 `Fan #N`（RPM）+ `Control #N`（占空比） |
| 曲线算在哪 | 守护进程里 | 插件里（LHM 只接受单档占空比） |

两个平台的曲线格式、预设按钮、`fanMode`/`fanMin`/`fanHysteresis`/`fanFailMode`
语义完全一致，面板看到的东西也一样。


### Windows 上的主板风扇调速

Windows 没有 sysfs，桌面主板（这里是 ASUS ROG STRIX X570-E，Nuvoton NCT6798D）的
PWM 只能由**内核态驱动**去写 I/O 口，普通进程做不到。所以插件沿用 Linux 的分工：
**插件只负责算曲线和下发，真正写 PWM 的是别人**——Windows 上这个「别人」是
[LibreHardwareMonitor](https://github.com/LibreHardwareMonitor/LibreHardwareMonitor)。
它把「计算曲线」和「写寄存器」拆开：LHM 的 HTTP 接口只接受**一档占空比**，
曲线由插件按 GPU 温度插值，每 5 秒下发一次。

一次性准备（本机已放在 `D:\code\misc\lhm-win\`，便携版，删目录即恢复原状）：

```powershell
# 提权运行：写 LHM 配置（Web Server 开启 + 托盘启动）、注册登录自启任务、重启 LHM
Start-Process pwsh -Verb RunAs -ArgumentList '-NoProfile','-File','D:\code\misc\lhm-win\setup-lhm.ps1' -Wait
```

之后 LHM 以最高权限随登录启动（不需要每次点 UAC），Web Server 监听
`127.0.0.1:8085`。不想要自启就 `schtasks /Delete /TN LibreHardwareMonitor /F`。

找通道（这一步只能靠听/看，LHM 给的是 `Fan #1..#7` 这种通用名字）：

```powershell
cd D:\code\misc\gpu-temp\fan-daemon
./lhm-control.ps1 -List                    # 每个通道的当前 RPM / 占空比
./lhm-control.ps1 -Probe -Seconds 4        # 逐个拉到 100%，看哪个 RPM 动了
./lhm-control.ps1 -Set 6 -Value 60         # 手动设一档
./lhm-control.ps1 -HandBack                # 全部还给固件
```

本机实测（X570-E + NCT6798D，7 个 PWM 通道）：

| 通道 | 空闲 RPM | 30% → 60% → 100% | 结论 |
|---|---|---|---|
| Fan #1 | 0 | 0 / 0 / 0 | 没接风扇 |
| Fan #2 | ~930 | 251 / 223 / 415 | 写占空比不跟（DC 模式或其它控制源） |
| Fan #3 ~ #5, #7 | 0 | 0 / 0 / 0 | 没接风扇 |
| **Fan #6** | **2711** | **1912 / 2552 / 3301** | **线性可控，就是它** |

所以本机配置是 `fanChannel: 6`、`fanMin: 40`。**注意 Fan #6 那条通道也参与给 CPU
散热**（把它拉到 100%，CPU 从 54 ℃ 降到 50 ℃），因此下限不能给到 0：`fanMin: 40`
保证任何曲线都不会把这条通道压到 2200 RPM 以下。换机器请先 `-Probe`，别照抄。

验证过的一端到另一端（真机，非模拟）：

- 面板点「全速」→ 插件写 `control/5 = 100` → 风扇 2711 → 3309 RPM，面板显示
  `Fan #6 · 3301 RPM · 100% · 手动`；
- 面板点「默认」→ 写 `value=null` → LHM 报回固件的 67.5%，风扇回到 ~2690 RPM，
  面板显示 `自动`，并提示「已恢复 BIOS 控制」。

![Windows 面板](docs/windows-panel.png)

安全约定（和 Linux 守护进程一致）：

- 默认 `fanMode: auto`，**装好不会自动接管风扇**，只有你在面板里点「应用」或某个预设才接管；
- 点「默认」、退出插件、或 `lhm-control.ps1 -HandBack` 会 `value=null`，把通道还给固件；
- GPU 读数连续失败时（`fanFailMode: default`）自动交还固件，不会拿一个读不到的温度继续跑曲线；
- 插件只碰 `/lpc/...` 下的通道，不会误碰显卡自己的 `Control` 传感器；
- **别把跟着 GPU 温度的曲线套到 CPU 风扇上**：先 `-Probe` 确认通道，再用 `fanMin`
  留一个安全下限。

LHM 只在它跑着的时候有效；插件重启后会重新发现通道，通道号不变。LHM 退出（或崩溃）
时它会把所有通道还给固件，面板会显示「连不上 LibreHardwareMonitor」。


## 配置（`cordis.patch.yml` 的行 `config`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `pollIntervalMs` | `5000` | 轮询间隔，夹在 1000–60000 |
| `timeoutMs` | `8000`（本包）/ 代码默认 4000 | 单次 `nvidia-smi` 与 LHM 请求超时，夹在 1000–30000 |
| `smi` | 自动发现 | 指定 `nvidia-smi` 绝对路径 |
| `fanBackend` | `auto` | `auto` / `hwmon`（仅 Linux）/ `lhm`（仅 Windows）/ `off` |
| `lhmUrl` | `http://127.0.0.1:8085` | LHM Web Server 地址 |
| `fanChannel` | `1` | Windows：LHM `Fan #N` 的 N（本机是 `6`） |
| `fanPwm` | `6` | Linux：控制的风扇通道（`pwm6`） |
| `socket` | `/run/gpu-fan-control.sock` | Linux 守护进程 socket；Windows 命名管道路径也可传入 |
| `fanMode` | `auto` | 启动时是否直接接管（`manual` 会立刻按曲线写） |
| `fanCurve` | `40:20,50:30,60:45,70:75,80:100` | 启动时的默认曲线 |
| `fanHysteresis` | `2` | 占空比变化小于该值时不再重写 |
| `fanMin` | `15` | 曲线下限（不少风扇 0% 会停转；本机设 `40`，见上） |
| `fanFailMode` | `default` | GPU 读数失败时 `default` 交还固件 / `hold` 保持最后值 |

## 配套风扇守护进程（`fan-daemon/`，仅 Linux）

插件只负责「看」和「下发」；真正写 PWM 的是 root 运行的守护进程：

```bash
sudo ./fan-daemon/install.sh          # 默认 pwm6，可用 PWM=2 INTERVAL=5 覆盖
```

- 每 5 s 读一次 GPU 温度，按曲线写主板 `pwm6`；
- 插件通过 Unix socket `/run/gpu-fan-control.sock`（root:hong 0660）改曲线；
- 退出（SIGTERM）时恢复 BIOS 自动控制；
- 方法、曲线、排查见 [`docs/fan-control.md`](docs/fan-control.md)。

Windows 上用 `fan-daemon/lhm-control.ps1` 代替（命令行版：`-List` / `-Probe` /
`-Set N -Value V` / `-HandBack`）。

## 测试

```powershell
node test\smoke.mjs                                  # Host 半边，含假 LHM 服务器
node test\smoke.mjs D:\code\misc\gpu-temp            # 指定插件目录
```

`test/lhm-mock.mjs` 是一个按 LHM 协议应答的迷你服务器（`/data.json` +
`/Sensor?action=Get|Set`，含一个会误导发现的 `/gpu-amd/...` 传感器），所以风扇链路能在
没有真 LHM、也不动机箱风扇的情况下验证。它复刻的是真 LHM 的两个细节：GET 只返回
`{value,min,max,format}`（没有 `result` 字段），`RawValue` 是 `"39.6 %"` 这种字符串。

