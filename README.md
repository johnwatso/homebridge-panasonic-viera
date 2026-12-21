<h1 align="center">Homebridge Panasonic Viera</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-panasonic-viera"><img src="https://img.shields.io/npm/v/homebridge-panasonic-viera.svg" alt="npm version"></a>
  <a href="https://homebridge.io/"><img src="https://img.shields.io/badge/homebridge-2.x-purple.svg" alt="Homebridge 2.x"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-22%20%7C%2024-339933.svg" alt="Node.js 22 or 24"></a>
  <a href="#what-you-get"><img src="https://img.shields.io/badge/HomeKit-Television-0f7fff.svg" alt="HomeKit Television"></a>
  <a href="#network-notes"><img src="https://img.shields.io/badge/control-local%20LAN-success.svg" alt="Local LAN control"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <a href="https://github.com/johnwatso/homebridge-panasonic-viera/issues"><img src="https://img.shields.io/github/issues/johnwatso/homebridge-panasonic-viera.svg" alt="GitHub issues"></a>
</p>

<p align="center">
  <img src="assets/homebridge-panasonic-viera.png" alt="Panasonic Viera GZ2000 TV in front of the Apple Home icon" width="320">
</p>

Your Panasonic Viera TV in Apple Home. Turn it on, switch to the PlayStation or open Netflix from the same TV tile. For the rest, open the remote in Control Centre.

Homebridge talks directly to the TV over your local network. The plugin has no runtime dependencies. Each TV appears in Apple Home as its own HomeKit television.

## What you get

- **Your own input list.** Pick the HDMI ports you use, put them in order and add the TV tuner or your favourite apps. Home remembers which inputs you rename or hide.
- **Remote control.** Navigate menus, control playback, adjust the volume and mute the TV. Choose what the Info button opens.
- **Live updates.** Change the volume or turn the TV off with the Panasonic remote and Home follows along. Homebridge checks every 30 seconds by default to catch missed updates.
- **Automatic reconnection.** If the TV drops its encrypted session, the plugin reconnects using the saved pairing key.

## What you need

- **Homebridge 2.x** running on **Node.js 22 or 24**.
- A Panasonic Viera TV with **TV Remote** support and a reserved IPv4 address on your network.
- Access to a terminal on the Homebridge machine for PIN pairing on 2018 and later models.

I’m testing the plugin on my **Panasonic GZ2000** (`TH-65GZ2000U`, 2019). Other Viera models with TV Remote support may work too. [Let me know how yours goes](#support).

## Get started

### 1. Set up the TV

Reserve the TV’s IP address in your router. On the TV, go to **Menu → Network → TV Remote App Settings** and turn on **TV Remote**, **Powered On by Apps** and **Networked Standby**. The names vary a little by model.

### 2. Install the plugin

In the Homebridge UI, open **Plugins**, search for [`homebridge-panasonic-viera`](https://www.npmjs.com/package/homebridge-panasonic-viera) and choose **Install**.

If you manage Homebridge with npm, install the plugin in the same environment as Homebridge.

```bash
npm install -g homebridge-panasonic-viera
```

### 3. Pair Homebridge with the TV

Turn the TV on. In a terminal on the Homebridge machine, run the following as the Homebridge user. Replace `192.168.1.50` with your TV’s address throughout this guide.

```bash
viera-tv pair 192.168.1.50
```

Enter the four-digit PIN shown on the TV. Once paired, the command lists the apps the TV reports. If your model doesn’t need a PIN, the command tells you and you can move on.

The pairing key is saved in `viera-tv/` inside Homebridge’s storage folder, separate from `config.json`. If you use a custom storage folder, add `--storage /path/to/homebridge` to the command.

### 4. Add the TV to Apple Home

1. In the Homebridge plugin settings, add the TV’s IP address. Choose the inputs and apps you want, save and restart Homebridge.
2. Wait for the Homebridge log to say the TV is ready.
3. In Apple Home, choose **Add Accessory → More Options**, select the TV and enter your **Homebridge pairing code**.

Add each TV separately, even if you’ve already added Homebridge to Home.

## Configuration

You can use the plugin settings in Homebridge or add this example to the `platforms` array in `config.json`. It gives the lounge TV two HDMI inputs and two apps.

```json
{
  "platform": "VieraTV",
  "name": "Viera TV",
  "tvs": [
    {
      "name": "Lounge TV",
      "ip": "192.168.1.50",
      "hdmiInputs": [
        { "number": 1, "name": "Apple TV" },
        { "number": 2, "name": "PlayStation" }
      ],
      "apps": ["Netflix", "YouTube"]
    }
  ]
}
```

Each entry in `tvs` accepts the following settings. Only `ip` is required.

| Setting | Default | What it does |
| --- | --- | --- |
| `ip` | Required | The TV’s IPv4 address. |
| `name` | TV’s own name | Name shown in Home. |
| `hdmiInputs` | HDMI 1 to 4 | List ports in display order. Omit this setting for all four, or use `[]` to hide them all. |
| `apps` | None | Apps to show as inputs. Use the names the TV reports. |
| `tuner`, `tunerName` | `false`, `TV` | Show the built-in tuner as an input and give it a name. |
| `infoButton` | `HOME` | Action for the remote’s Info button. Choose `HOME`, `INFO`, `MENU`, `SUBMENU` or `APPS`. |
| `mac` | Detected automatically | MAC address for Wake-on-LAN. Set it if the TV won’t wake. |
| `refreshInterval` | `30` | Seconds between checks for missed changes, from 10 to 300. |
| `eventPort` | `0` | TCP port on Homebridge for updates from this TV. Zero picks a free port. |

## Network notes

On the same local network, the default settings usually work. If the TV and Homebridge are on different VLANs, check both directions.

| From | To | Destination port | Purpose |
| --- | --- | --- | --- |
| Homebridge | TV | TCP `55000` | Pairing, control and subscriptions |
| TV | Homebridge | TCP `eventPort` | Live status updates |
| Homebridge | TV | UDP `9` | Wake-on-LAN |

For a firewall rule, set a different fixed `eventPort` for each TV and allow that TV to reach the port on Homebridge. Some models, including the GZ2000, may refuse commands from another subnet. If that happens, try a source NAT (masquerade) rule limited to traffic from Homebridge to the TV on TCP `55000`.

## Troubleshooting

**The TV turns off but won’t turn on.** Check **Powered On by Apps** and **Networked Standby**. If the TV uses Wi-Fi, try setting `mac` to its Wi-Fi MAC address.

**Home shows the wrong power state.** Check that the TV can send updates back to Homebridge. See [Network notes](#network-notes) if you use a firewall or separate VLANs.

**Home shows the wrong input.** Viera TVs don’t report which HDMI port is active. The GZ2000 also doesn’t report the current app. In those cases Home shows the last input you selected in Home, even if you switch with the Panasonic remote.

**Homebridge says the TV may need pairing again.** Turn the TV on, [pair it again](#3-pair-homebridge-with-the-tv) and restart Homebridge.

### Test without Homebridge

Run these commands individually on the Homebridge machine. The first reads the TV’s status, the second switches to HDMI 1 and the third prints live updates until you press **Ctrl+C**.

```bash
viera-tv status 192.168.1.50
viera-tv key 192.168.1.50 HDMI1
viera-tv watch 192.168.1.50
```

The `status` and `watch` commands each use a temporary port for updates, even if you set a fixed `eventPort` in the plugin.

## Support

If you’re trying another model or something isn’t working, please [open an issue on GitHub](https://github.com/johnwatso/homebridge-panasonic-viera/issues). Include the TV model and year, your Homebridge and Node.js versions, whether the TV is on a separate VLAN and what happened when you tried the control. Leave out your PIN, Homebridge code and the contents of the `viera-tv/` folder.

See the [changelog](CHANGELOG.md) for release notes.

## Credits

The [panasonic-viera](https://github.com/florianholzapfel/panasonic-viera) and [homebridge-vieramatic](https://github.com/AntonioMeireles/homebridge-vieramatic) projects worked out how Panasonic’s pairing and encryption work. This plugin implements the protocol independently and is not affiliated with Panasonic.

## License

[MIT](LICENSE)
