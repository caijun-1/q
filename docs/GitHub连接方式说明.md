# Q GitHub 连接方式说明（密钥 / 令牌）

> 整理时间：2026-12-03
> 结论先说：**不是 SSH 密钥，也没有用密码**。用的是 Git Credential Manager 通过浏览器 OAuth 授权拿到的**访问令牌**，保存在 Windows 凭据管理器里。

本文适用于 Q 的两个 GitHub 目标：

| 目标 | 仓库 | 用途 |
| --- | --- | --- |
| Q 桌面端 | `caijun-1/q` | 应用源码、版本标签、GitHub Release |
| 资料库站点 | `caijun-1/q-site` | 静态站点、GitHub Pages |

---

## 一、实际使用的凭据

| 项目 | 值 |
| --- | --- |
| 凭据类型 | OAuth 访问令牌（不是 PAT，也不是 SSH key） |
| 令牌前缀 | `gho_` |
| 令牌长度 | 40 位 |
| GitHub 账户 | `caijun-1` |
| 权限范围 | `gist`、`repo`、`workflow` |
| 过期时间 | API 未返回过期信息（OAuth 令牌通常长期有效，除非组织策略或手动撤销） |
| 存储位置 | Windows 凭据管理器 → Windows 凭据 → 普通凭据 |
| 凭据目标名 | `git:https://github.com`（内部类型 `LegacyGeneric`，用户名 `caijun-1`） |
| 凭据助手 | Git Credential Manager，配置在 Git for Windows 的 `etc/gitconfig`（本机为 `D:/Programs/Git/etc/gitconfig`，`credential.helper=manager`） |

权限说明：

- `repo`：读写仓库、创建 Release、上传附件、更新 Pages 内容。
- `workflow`：能推送 `.github/workflows` 相关改动。
- `gist`：能读写 Gist（当前发布流程没用到）。
- 没有 `admin:org`、`delete_repo` 这类高危权限。

这套权限足够完成 Q 的源码推送、打标签、创建 Release，以及更新 `q-site` 站点仓库。

---

## 二、令牌是怎么来的

本机没有安装 `gh` CLI，也没有手工创建 PAT。流程是：

1. 第一次执行 `git clone` / `git push` 时，Git Credential Manager 打开浏览器；
2. 在浏览器里登录 GitHub 并点击授权；
3. GCM 拿到 OAuth 令牌，写入 Windows 凭据管理器；
4. 之后所有 git 操作自动复用，不再弹窗。

所以它绑定的是「Git Credential Manager 这个 OAuth 应用」，不是某个手写密钥。

Q 当前目录还不是 Git 仓库，首次把 Q 推到 `caijun-1/q` 时，会复用同一套凭据，不需要重新申请令牌。

---

## 三、怎么查看

### 方式 1：图形界面（推荐）

控制面板 → 用户账户 → 凭据管理器 → Windows 凭据 → 找到 `git:https://github.com` → 点「显示」，输入 Windows 账户密码即可看到令牌明文。

### 方式 2：命令行读取（发布脚本就是这么做的）

```powershell
$cred = "protocol=https`nhost=github.com`n`n" | git credential fill
$token = ($cred | Where-Object { $_ -like "password=*" }) -replace '^password=', ''
"len=" + $token.Length + " prefix=" + $token.Substring(0, 4)
```

注意：这条命令只适合自己本机执行，**不要在录屏、截图、聊天窗口里跑**，也不要把输出贴到任何地方。

---

## 四、Q 的脚本怎么用它

发布脚本不保存令牌，每次运行时现场读取：

```powershell
$cred  = "protocol=https`nhost=github.com`n`n" | git credential fill
$token = ($cred | Where-Object { $_ -like "password=*" }) -replace '^password=', ''

$headers = @{
    Authorization = "token $token"
    "User-Agent"  = "Q-Release"
    Accept        = "application/vnd.github+json"
}
```

### 4.1 普通 git 通道可用时

直接走 git 即可，GCM 会自动带上令牌：

```powershell
git push origin main
git push origin v0.8.1
```

### 4.2 git / 网页通道不稳定时

在这台机器上，普通 `github.com` 的 git/网页通道有时不稳定，可以改用 GitHub API 完成发布。脚本只需要 `repo` + `workflow`，与现有令牌一致。

常用端点：

- `api.github.com`：查提交、建 blob/tree/commit、更新 ref、建 Release、查 Pages。
- `uploads.github.com`：上传 Release 附件。

创建 Q 的 GitHub Release 示例：

```powershell
$notes = Get-Content "docs\release-notes.md" -Raw
$body = @{
    tag_name   = "v0.8.1"
    name       = "Q v0.8.1"
    body       = $notes
    draft      = $false
    prerelease = $false
} | ConvertTo-Json

Invoke-RestMethod `
  -Method Post `
  -Uri "https://api.github.com/repos/caijun-1/q/releases" `
  -Headers $headers `
  -Body $body `
  -ContentType "application/json"
```

更新站点仓库内容时，同样可以通过 Git Data API 先创建 blob/tree/commit，再更新 `refs/heads/main`，这就是 `q-site` 之前的发布方式。

### 4.3 只给脚本传令牌（不落盘）

临时在会话里设置环境变量，脚本内改为读取 `$env:GITHUB_TOKEN`：

```powershell
$env:GITHUB_TOKEN = $token
```

不要把令牌写进 `.ps1` 后提交。

---

## 五、换一台机器 / 换一个工具怎么连

### 方案 A：继续用浏览器授权（最省事）

安装 Git for Windows（自带 GCM），首次 `git clone` 时按提示在浏览器登录，令牌会自动写入新机器的凭据管理器。

### 方案 B：手工创建 PAT

1. 打开 GitHub → Settings → Developer settings → Personal access tokens；
2. classic 令牌勾选 `repo`、`workflow`、`gist`；或 fine-grained 令牌授权 `caijun-1/q` 和 `caijun-1/q-site` 的 Contents / Actions / Pages 读写；
3. 复制令牌（只显示一次）；
4. 写入本机凭据：

```powershell
"protocol=https`nhost=github.com`nusername=caijun-1`npassword=<粘贴新令牌>`n" | git credential approve
```

之后 `git credential fill` 和现有脚本会直接读到新令牌，代码不用改。

### 方案 C：直接给脚本传令牌（不落盘）

临时在会话里设置环境变量，脚本内读取 `$env:GITHUB_TOKEN` 即可。不要把令牌写进 `.ps1` 后提交。

---

## 六、撤销与轮换

- 撤销 OAuth 授权：GitHub → Settings → Applications → Authorized OAuth Apps → 找到 Git Credential Manager → Revoke。
- 撤销后本机令牌立即失效，下次 git 操作会重新弹浏览器登录。
- 只换本机：凭据管理器里删除 `git:https://github.com`，再执行一次 git 操作重新授权。
- 怀疑泄露：先撤销，再检查最近的 commit、Release、Actions 记录。

---

## 七、常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `no stored github credential` | 凭据不存在，或子进程读不到 | 在同一个 shell 里执行，先跑一次 `git credential fill` 登录 |
| `refusing to work with credential missing protocol field` | 管道输入被改写 / 在子进程里执行 | 改用当前会话直接执行脚本 |
| 401 Bad credentials | 令牌被撤销或过期 | 重新授权或换 PAT |
| 403 Resource not accessible | 缺 `repo` / `workflow` 权限 | 补权限或换新令牌 |
| Release 能建但附件 404 | 用了 `api.github.com` 传附件 | 附件改走 `uploads.github.com` |
| 推送 Q 时提示仓库不存在 | `caijun-1/q` 还没创建 | 先在 GitHub 创建仓库，再加 remote 或调用创建 API |

---

## 八、安全约定

1. 令牌只存在于 Windows 凭据管理器，脚本每次现场读取，不写文件、不打印。
2. 不把令牌贴进聊天、Issue、commit、日志或截图。
3. 发布脚本只申请 `repo` + `workflow`，不申请组织管理、删除仓库等权限。
4. 任何一次令牌出现在公开位置，立即按第六节撤销并重新授权。
5. 提交前检查 `git status`，确认没有 `.env`、密钥、`q.db/`、`.fusion-data/`。
