# Zeus

Zeus deploys web apps from git repos onto this machine. Each app runs in its own rootless Podman container and can be kept local, shared on your tailnet, or made public at `https://<app>.<tailnet>.ts.net`.

## Set up

1. Install the packages and let your services run while you are signed out:

   ```
   sudo apt install podman passt uidmap nftables
   sudo loginctl enable-linger $USER
   ```

2. Install Node 24 or later from nodejs.org. Ubuntu's own Node package cannot run TypeScript.
3. For sharing, add this to your Tailscale policy file, keeping any entries already there:

   ```
   "tagOwners": { "tag:zeus": ["autogroup:admin"] },
   "nodeAttrs": [ { "target": ["tag:zeus"], "attr": ["funnel"] } ]
   ```

   Then create an OAuth client with only the **Auth Keys: Write** scope and the tag `tag:zeus`. Save its secret in `~/.config/zeus/tailscale-secret`, readable only by you.
4. From this folder, run `node src/cli.ts install`. It starts the web page, shares it on your tailnet, and adds a `zeus` command in `~/.local/bin`.
5. Run `zeus password`, type a password of at least 10 characters, press Enter, then Ctrl-D.

## What an app needs

- A `Dockerfile` in the top folder of the repo.
- A web server listening on `0.0.0.0` at the port in the `PORT` variable. Zeus uses the port you set, or the image's single `EXPOSE` port, or 3000.
- An answer with a status below 500 at the health check path within 60 seconds of starting.
- Anything it wants to keep written to `/data` (you can change this path). Everything else is lost on a rebuild.

## Good to know

- A failed build or health check leaves the earlier version running. Rolling back switches the code, not the data.
- Deleting an app keeps its data unless you ask otherwise. A new app with the same name picks it up again. To clear it later: `zeus delete <app> --delete-data`.
- Tailscale may keep listing a deleted app's machine. Remove it in the admin console, or a new app with that name gets a different address.
- For private repos, use an access token limited to reading the repos you deploy. Save it on the web page or with `zeus token github.com`.
- Only deploy code you trust. Containers are isolated, but one that broke out would have your user's access.
- Apps can connect to the internet, but not to your home network, your tailnet or this machine. The blocked addresses are worked out each time the app's pod starts, so restart your apps if this machine moves to another network.
- To lift that for an app that needs it, use `zeus set <app> --private-network allow`. The app can then reach everything this machine can, and looks like you on your tailnet. That is one reason the web page has its own password.

## Using the graphics device

Apps cannot see it unless you allow it, on the web page or with `zeus set <app> --gpu allow`. This passes `/dev/dri/renderD*` into the app and keeps your user's groups. The app's image still needs the matching driver, such as `i965-va-driver` for older Intel chips.

Your user must be in the `render` group, and Zeus only picks that up after a restart:

```
sudo usermod -aG render $USER
sudo reboot
```

Allowing it gives the app a direct line to the graphics driver, and your user's other groups apply to its files. Only do it for apps you trust.

## Where things are

- `~/.local/share/zeus/apps/<app>/`: settings, data and the last deploy log
- `~/.config/zeus/`: password hash, git tokens and the Tailscale secret
- `~/.config/containers/systemd/zeus-*`: generated service files, overwritten by Zeus
- Zeus's own log: `journalctl --user -u zeus`

## Tests

`node --test test/*.test.ts` deploys and removes a real container, so it needs Podman.

## License

[MIT](LICENSE)
