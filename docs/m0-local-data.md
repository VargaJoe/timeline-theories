# Helyi sense/NET és adatpillanatkép

## Indítás és megőrzés

A [Docker útmutató](local-docker.md) két külön indítást ír le. A gyors próba szintetikus mintát használ. Teljes importhoz az üres stock adattárat válaszd. A két adathalmaz ugyanazt a projektútvonalat használná.

A `timeline-stock` saját SQL-, repository- és SNAuth-volume-okat kap. A helyi állapot a `deployment/.local/stock/` mappában van. A bootstrap az új adatbázis adminisztrátori kulcsával konfigurálja a helyi SNAuth-ot, lecseréli az alapértelmezett adminjelszót, majd ellenőrzi a két tesztfiókot. A böngészőbe nem kerül adminisztrátori kulcs. A `deployment/scripts/m0-preservation.ps1` a korábbi fájlok mentett lenyomatát ellenőrzi.

## Tartalomtípusok

A `scripts/m0-provision.cjs` az öt verziókövetett XML-t telepíti. A Timeline típust a gyári Folder kezeli. A TimelineEntry, MediaItem és BookMediaItem a gyári GenericContent osztályt használja. A négy definíció a 2026. december 26-án letöltött éles sémát követi. A referenciaellenőrzés a telepített XML-eket bájtonként összeveti a forrásfájlokkal. Az ApiKeyStore külön helyi típus.

## Teljes, csak olvasó production pillanatkép

```powershell
node scripts/m0-snapshot.cjs
node scripts/m0-snapshot.cjs --verify deployment/.local/snapshots/<timestamp>
```

Az exporter a Codex konfigurált `sensenet-plastice` HTTP MCP endpointját használja; megőrzi a `Mcp-Session-Id` headert, kizárólag olvasó eszközöket enged, és soha nem nyomtat Authorization/API-key headert. A repository kötelezően `https://plastice.sensenet.cloud/`. A teljes `/Root/Content/timelines` fát stabil ID-sorrendben, lapozva olvassa; mindkét filter explicit kikapcsolt, ezért Hidden és privát tartalom is bekerül. Más project, production user, identity, password, token és kulcs nem exportálható. A rendszermezőkben levő identity hivatkozások kizárási szabálya a manifestben szerepel.

A `contents.json` forrásonként tartalmazza az eredeti ID/path/type értékeket, tisztított nyers MCP mezőket és típusosan normalizált mezőket. Choice és Reference JSON-szövegek valódi tömbbé alakulnak; szöveges JSON (például ExternalLinks) megmarad szövegnek. A hét típus/őstípus XML-je, örökölt mezőmetaadata, időbélyegei és minden fájl SHA256-e is megmarad.

A Binary és CoverImageBin mezők letöltése kizárólag GET, az ellenőrzött source eredet, project content ID és mező `media_src` végpontja alapján, redirect nélkül történik. Nincs külső URL-ekről vagy szolgáltatói credentialből kikövetkeztetett letöltés. Üres opcionális bináris mező is kap manifestbejegyzést és üres-stream SHA256-et.

Ellenőrzött futás: `2026-10-13T14-32-10-703Z`; 14:32:10–14:33:11 UTC:

| Forráshalmaz | Darab |
| --- | ---: |
| Összes project record | 2998 |
| Workspace / Folder | 1 / 66 |
| Timeline | 66 |
| Timeline, Hidden=false | 49 |
| Nem Hidden public / private Timeline | 44 / 5 |
| MediaItem / BookMediaItem | 1429 / 8 |
| TimelineEntry | 1428 |
| Bináris mező, nem üres / üres | 415 / 1088 |
| Bináris byte összesen | 24 470 661 |

A teljes 66 Timeline között IsVisible=true 46, false 20; 17 Hidden. Az identitás-/kulcskizárás miatt ez project-data snapshot, nem teljes SenseNet security/database backup. Nem tranzakciós export: az elején/végén ellenőrzött inventory és másodperces source időbélyegek nem zárnak ki minden közben történt írást. A pillanatkép ellenőrzése sérült hash, hiányzó oldal/mező/bináris, ismételt oldal, duplikált ID/path, scope- vagy referenciarés esetén leáll.

Ez külön formátum a veszteséges alkalmazási ZIP exporttól. Restore-hoz a teljes manifest kell.

## Helyi restore és integritás

```powershell
node scripts/m0-restore.cjs deployment/.local/snapshots/<timestamp>
node scripts/m0-restore.cjs deployment/.local/snapshots/<timestamp> --verify
node scripts/m0-acl.cjs deployment/.local/snapshots/<timestamp>
node scripts/m1-local-inventory-setup.cjs
```

A restore transportja kizárólag a fix localhost repository/auth portokra enged kérést. A source ID-k egy explicit `restore-journal.json` old→new ID-térképet kapnak. Szülők előbb jönnek létre, a belső hivatkozások második menetben kapják a helyi ID-t, és csak utána kerülnek vissza a binárisok. Sem cím szerinti deduplikáció, sem automatikus sorrendjavítás nem történik.

A tartalmi mezők, Choice értékek, referencia-sorrend, Position és ReleaseOrderPosition, ismételt mű-előfordulások és az összes bináris hash ellenőrzött. A server által generált ID/path-depth/version/audit identity mezők helyi értékeket kapnak; az eredeti audit dátum és metaadat a source snapshotban megmarad. Opcionális szöveg null/üres és Choice null/üres tömb reprezentációja szemantikailag összevetett, a nyers source érték továbbra is a snapshotban van.

A restore és a verify a teljes hét forrásséma mezőlistáját előzetesen ellenőrzi, és unsupported, nem readOnly/nem generated/nem identity mezőtípus esetén még helyi írás vagy API-kérés előtt megáll. A `schemaCoverage` a jelentésben név és típus szerint elkülöníti a scalar/reference, Binary, readOnly, server-generated és identity/version kizárásokat. A rögzített source mezőszámok: Workspace 72, Folder 65, Timeline 73, MediaItem 75, TimelineEntry 74, BookMediaItem 80, GenericContent 64; unsupported tartalmi mező egyikben sincs. A Binary ág mind az 1503 mező külön SHA256-ellenőrzését végzi. Az eredeti source alapján külön, API-kérés nélkül is ellenőrzött `restore-schema-coverage.json` megőrzi ezt a coverage bizonyítékot.

Rerun ugyanazzal a content- és teljes manifest-hash-sel a befejezett restore-t ellenőrzi, és nem írja újra. Más snapshot vagy megváltozott, nem a journal tulajdonában levő cél nem írható felül. Elveszett POST-válasz után csak a már journal-tulajdonú szülő alatt, pontos típus/forrásmező egyezéssel fogadható vissza a létrejött elem; eltérés megállítja a restore-t.

A `restore-verification.json` jelentés külön listáz count/field/reference/order/binary eltérést, orphan hivatkozást, duplikált path/Position és ismételt művet. A forrásban egy megőrzött ismétlés van: Arrowerse, source media 4326, entry 4327 és 4329. Nem orphan és nem duplikált pozíció. A 2026. októberi környezetben ellenőrzött restore 2998/2998 record, nulla field/reference/binary/order eltérés.

## Helyi jogosultságok

A teljes import után az explicit ACL-beállítás csak a helyi tesztfiókokra és a Visitorra vonatkozik. A minta a saját létrehozásakor kap jogokat. A Timelines mappát a látogató és az olvasó csak helyben olvashatja, az új timeline alapból privát. A publikus mintára külön olvasási jog kerül, amelyet az alatta található bejegyzések is örökölnek.

Az IsVisible és a Hidden mező változása nem módosítja a gyári ACL-t. Olvasási jogot a CMS-ben kell adni és visszavonni. Egy cím szerkesztése kizárólag tartalmi módosítás. A teszt ellenőrzi az ACL változatlanságát, valamint az olvasás, az expandált referencia és a kép elérését engedélyezés és visszavonás után.

```powershell
node scripts/m0-snauth-smoke.cjs
npm run test:privacy
npm run test:reference
```

A teljes mentésre épülő backend- és perzisztenciatesztekhez a szintetikus minta nem elegendő. A 2026. októberi [ellenőrzési jegyzőkönyv](m0-verification-2026-10-13.md) a korábbi környezetet dokumentálja.
