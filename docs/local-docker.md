# Helyi alkalmazás gyári sense/NET-tel

A `timeline-stock` Compose-projektben SQL Express, a gyári `sensenetcsp/sn-api-sql` és a gyári `sensenetcsp/sn-auth` fut. A pontos képeket a `deployment/docker-compose.yml` rögzíti. A `timeline-stock-app` projekt az alkalmazást, a Functions folyamatot és a helyi naplót kezeli. Az előző környezet volume-jai és fiókjai külön maradnak.

## Első indítás

Docker Desktop Linux konténerekkel, PowerShell 7, .NET SDK a localhost tanúsítványhoz és Node.js 22 szükséges. A 41016, 41017 és 8080 port legyen szabad. A gyökérben lévő privát `.env` fájlban a helyi próbához a `TIMELINE_DOCKER_PROFILE=m0-local` értéket használd.

```powershell
if (-not (Test-Path -LiteralPath .env)) { Copy-Item .env.example .env }
pwsh -File deployment/scripts/m0-bootstrap.ps1 -Sample
docker compose -f compose.local.yaml up -d --build
npm run local:check
```

A `-Sample` egyetlen szintetikus Western Brothers timeline-t, egy bejegyzést és egy mintaképes médiát hoz létre egy üres projektben. A kép a médiához tartozik, a listaborítót a kliens állítja össze. A kis tesztkép a letöltés és a megjelenítés ellenőrzésére szolgál. A fejléc opcionális háttérképe hiányzik a mintából, így a kliens a színátmenetet használja.

Ha teljes [pillanatképet töltesz vissza](m0-local-data.md), üres adattárral indulj. A bootstrap parancsból hagyd ki a `-Sample` kapcsolót. Az alkalmazást csak a visszatöltés, a helyi jogok beállítása és az inventory létrehozása után indítsd.

A fejlesztői HTTPS tanúsítvány bizalmát a `dotnet dev-certs https --check --trust` paranccsal ellenőrizheted. Szükség esetén a bootstrap `-TrustCertificate` kapcsolója a helyi felhasználó jóváhagyását kérheti. A TLS-ellenőrzés végig aktív.

## Használat és ellenőrzés

Nyisd meg a [szűrt listát](https://localhost:8080/timelines?filter=w), majd a Western Brothers kártyát. A **Login with SNAuth** gomb a helyi belépési oldalra visz. A két tesztfiók az `M0Reader` és az `M0Editor`. A jelszavak a privát `deployment/.local/stock/accounts.json` fájlban vannak.

```powershell
pwsh -File deployment/scripts/m0-runtime.ps1 start
docker compose -f compose.local.yaml up -d
npm run local:check
node scripts/m0-snauth-smoke.cjs
npm run test:privacy
npm run test:reference
```

A `local:check` egyszer ellenőrzi az alkalmazást, a tartalmat és az SNAuth válaszát. A hitelesítés nélküli tokenellenőrzésnél a 401 a várt válasz. A külön belépési próba mindkét fiókkal ellenőrzi a repository által visszaadott azonosítót. Hidegindításkor várd meg a repository keresőindexének elkészültét. A napló a `docker logs --tail 40 timeline-stock-repository-1` paranccsal érhető el.

Forrásváltozás után az `npm run local:up` újraépíti az appot. A leállítás megtartja az adatokat.

```powershell
docker compose -f compose.local.yaml stop app
pwsh -File deployment/scripts/m0-runtime.ps1 stop
```

## Hálózat és helyi állapot

A böngésző az alkalmazást a `https://localhost:8080`, a repositoryt a `https://localhost:41016`, az SNAuth szolgáltatást a `https://localhost:41017` címen éri el. Az app konténere a saját loopback portjait Docker Desktopon a `host.docker.internal` cím felé továbbítja. Távoli célnál nincs ilyen továbbítás.

A `m0-local` profil SNAuth-ot használ akkor is, ha a korábbi helyi .env fájlban még más hitelesítés szerepel. Távoli célhoz a privát .env fájlban használd a `development` vagy a `production-readonly` profilt a tényleges HTTPS-címekkel és hitelesítési beállításokkal.

A `deployment/.local/stock/` mappában vannak a helyi tanúsítványok, a beállítások, az inventory és az alkalmazás `netlify-app-blobs` naplója. Az alkalmazás csak a tanúsítványokat, a publikus profilokat és az inventory fájlt kapja olvasásra, valamint a saját naplóját írásra. Az eredeti képeket és változatokat a CMS tárolja. A privát fájlok kimaradnak a Gitből és az alkalmazás Docker-képéből.
