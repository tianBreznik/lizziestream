# Cloudflare Tunnel setup

The compose file includes a `tunnel` service (profile: `tunnel`) that runs
`cloudflared` using a token from Cloudflare Zero Trust.

## 1. Create a tunnel

1. Go to [Cloudflare Zero Trust](https://one.dash.cloudflare.com/)
2. **Networks → Tunnels → Create a tunnel**
3. Choose **Cloudflared**, name it e.g. `lizziestream`
4. Copy the **tunnel token**

## 2. Configure the public hostname

In the tunnel settings, add a public hostname:

| Field | Value |
|---|---|
| Subdomain | whatever you want (`watch`, `lizzie`, …) |
| Domain | a domain on your Cloudflare account |
| Type | HTTP |
| URL | `app:3000` |

Important: the service URL must be `app:3000` (the Docker Compose service
name), not `localhost:3000`, because cloudflared runs in its own container
on the same compose network.

## 3. Put the token in `.env`

```bash
cp .env.example .env
# edit .env — set PASSWORD and TUNNEL_TOKEN
```

## 4. Run with the tunnel

```bash
docker compose --profile tunnel up -d --build
```

Without a tunnel (local only):

```bash
docker compose up -d --build
```

Then open http://localhost:3000

## Notes

- Set a strong `PASSWORD` before sharing the URL.
- `SECURE_COOKIES=true` is correct once you are on HTTPS via Cloudflare.
- For local http://localhost testing you can set `SECURE_COOKIES=false`.
