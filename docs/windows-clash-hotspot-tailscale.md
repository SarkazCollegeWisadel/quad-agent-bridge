# Windows hotspot, Clash Verge Rev and Tailscale

The Windows mobile hotspot uses Internet Connection Sharing (ICS). When its upstream is a physical Ethernet interface and TUN captures broad routes, the forwarding path can feed back into the TUN interface. The example below restricts TUN to the pools used for synthetic DNS addresses and leaves private subnets to Windows routing. Use Global Merge and Global Script in Clash Verge Rev so subscription refreshes retain the changes. [Community issue #8226](https://github.com/clash-verge-rev/clash-verge-rev/issues/8226) · [Mihomo TUN reference](https://wiki.metacubex.one/en/config/inbound/tun/)

Windows 移动热点使用 ICS。热点共享物理以太网，而 TUN 又接管宽泛的路由时，可能出现转发回环。此模板把 TUN 路由限制在 Fake-IP 地址池。私网仍使用 Windows 路由。把它放入 Clash Verge Rev 的全局合并和全局脚本，避免刷新订阅时覆盖配置。

## Global Merge | 全局合并

Set these pools to match the effective Fake-IP DNS configuration. In versions where GUI TUN settings take precedence, align the saved TUN DNS mode and DNS hijacking settings with the template. Keep the TUN switch in the GUI under the operator's control. [Clash Verge Rev configuration generation](https://github.com/clash-verge-rev/clash-verge-rev/blob/v2.5.10/src-tauri/src/enhance/mod.rs)

按实际 Fake-IP 地址池调整路由。若版本会优先使用 GUI 保存的 TUN 参数，需同步保存的 DNS 模式和 DNS 劫持设置。TUN 总开关由操作者在 GUI 中管理。

```yaml
tun:
  dns-mode: native
  dns-hijack: []
  route-address:
    - 198.18.0.0/16
    - '2001:2::/64'
  route-exclude-address:
    - 100.64.0.0/10
    - 192.168.137.0/24
    - 10.0.0.0/8
    - 172.16.0.0/12
    - 192.168.0.0/16
    - 169.254.0.0/16
    - 'fc00::/7'
    - 'fe80::/10'
```

## Global Script | 全局脚本

In a network where Tailscale control and DERP already require a proxy, set `controlPolicy` to the existing working group and carry forward any verified TCP/443 DERP IP rules. Place those rules ahead of process-based `DIRECT`. For a network where public Tailscale connectivity is direct, keep `controlPolicy` set to `DIRECT`.

如果公开控制面和 DERP 依赖代理，把 `controlPolicy` 填成当前已验证的分组，并保留已验证的 DERP TCP/443 IP 规则。这些规则排在进程直连之前。如果这些公共端点原本就走直连，`controlPolicy` 可保留为 `DIRECT`。

```js
function main(config) {
  var controlPolicy = 'DIRECT';
  var groups = (config['proxy-groups'] || []).map(function (group) { return group.name; });
  var canRouteControl = controlPolicy === 'DIRECT' || groups.indexOf(controlPolicy) !== -1;
  var control = canRouteControl ? [
    'DOMAIN,controlplane.tailscale.com,' + controlPolicy,
    'DOMAIN,login.tailscale.com,' + controlPolicy,
    'DOMAIN-WILDCARD,derp*.tailscale.com,' + controlPolicy
  ] : [];
  var local = [
    'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
    'IP-CIDR,192.168.137.0/24,DIRECT,no-resolve',
    'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    'IP-CIDR6,fc00::/7,DIRECT,no-resolve'
  ];
  var processes = canRouteControl ? [
    'PROCESS-NAME,tailscale.exe,DIRECT',
    'PROCESS-NAME,tailscaled.exe,DIRECT'
  ] : [];
  var top = control.concat(local, processes);
  config.rules = top.concat((config.rules || []).filter(function (rule) { return top.indexOf(rule) === -1; }));
  return config;
}
```

Verify the effective Mihomo config after merging, including any per-profile script. Test physical direct access, the system proxy, a Fake-IP request through TUN, and a Tailnet peer. If the hotspot still shares through Ethernet while forwarding is enabled, first confirm no devices are connected, then rebind the hotspot to the eligible Mihomo upstream and repeat the tests. For devices already connected, defer rebinding to a maintenance window.

检查 Mihomo 最终生成的配置，纳入订阅自己的脚本，然后分别验收物理直连、系统代理、一条走 TUN 的 Fake-IP 请求，以及一条 Tailnet 对端连接。如果热点仍共享以太网且 IPv4 转发已开启，先确认热点没有设备连接，再切到符合条件的 Mihomo 出口并复测。有设备连接时等维护窗口再切换。
