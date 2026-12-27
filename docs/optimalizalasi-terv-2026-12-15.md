# Timeline Theories – optimalizálási terv

2026. december 15. · Megvalósítás és visszamérés 2026. december 16–27.

## Megvalósult változat

A jelenlegi React-alkalmazásban megtartottuk a sense/NET tartalomfát. A látogatói belépési pont a [displayRepository.ts](../client/services/displayRepository.ts). A bejelentkezett, írásra konfigurált felületen az **Edit mode** kapcsoló nyitja meg a szerkesztési lehetőségeket. A műveletek jogosultságát továbbra is a CMS dönti el. A látogatói oldalakhoz nem kell működő alkalmazás-gateway.

| Helyi Chrome-próba, W | Kattintható link medián | Borító medián | Borító p90 |
|---|---:|---:|---:|
| 10 új böngészőkörnyezet | 621 ms | 881 ms | 1 275 ms |
| 10 ismételt megnyitás ugyanabban a környezetben | 329 ms | 580 ms | 816 ms |

A helyi, csak olvasó build statikus fájljait a teszt helyből szolgálta ki, a CMS a valódi plastice repository volt. A Chrome ablakmérete 1440 × 900. A mérés navigációtól az első kártyalink DOM-beli megjelenéséig, illetve a kép sikeres betöltési eseményéig tartott. A p90 a sorba rendezett tíz időből a kilencedik. A böngésző hálózati útválasztása miatt a második megnyitás nem tekinthető teljes HTTP-cache mérésnek. A helyi és az éles mérések külön minták.

- Mind a 20 W mintában egyetlen `loadCollection` és a kész 800 px-es WebP letöltése szolgálta ki a kártyát. A közös három kérés az azonosítás módjának felderítése, a háttér metaadata és maga a háttér. Nulla `snapshots`, `lookup`, `capabilities` vagy képenkénti jogosultságvizsgálat indult.
- A [kártyaolvasó](../client/services/cardReader.ts) az aktív készlet mutatóját és a fájlokat olvassa. A receptet tároló köztes mappák kizárólag a CQL-feltételben szerepelnek. A méretet a látható hely és a képernyő pixelsűrűsége dönti el. A [poszterszám felismerése](../client/utils/posterCount.ts) a már dekódolt kép rögzített kereteit használja. A különböző méretekkel, 1–12 poszterrel és kétféle átlátszósággal végzett 72 Chrome-próba sikerült. Ha a böngésző nem engedi a képpontok olvasását, az eredeti kép látható marad.
- A levágható vegyes oldal miatt az alkalmazás nem tesz belső `.TOP` korlátot a képek mellé. Betűszűrőnél egy teljes, legfeljebb 100 soros vegyes választ használ. Csonkoláskor, lapozáskor, az összes timeline és a médiatár esetén előbb a kártyákat lapozza, majd a laphoz közösen olvassa a képadatokat. A régi montázsok közösen kapják a kibontott médiákat. A 6+6 kártyás próba 12 egyedi útvonalat eredményezett. A böngésző vissza gombja a lapméretet és a görgetést is visszaállította. A visszatéréskor legfeljebb 500 sort kérünk újra.
- A [timeline-részlet](../client/services/timelineDetailReader.ts) a fejlécben szereplő típusnak megfelelő sorrendben, lapokban olvassa a bejegyzéseket és azok médiáit. A lapon szereplő egyedi médiaazonosítókhoz egy közös, lapozható SN Client-lekérdezés adja a képméreteket. Képadathiba esetén a címek továbbra is olvashatók. A [médiatár](../client/services/mediaReader.ts) az almappákat is kezeli. Ellenőrzött útvonalak a W, R, C, All, Western Brothers, médiatár, They Call Me Trinity és a mobil W. A `renderApp` tömörített mérete kb. 359 kB-ról 213 kB-ra csökkent.
- A 4.2.0-s kliens `enableautofilters` eltérését kizárólag a képtárolók lekérdezésénél kezeljük.

### P4 – Szerkesztés SNAuth-tal

A #80 látogatói változásait a #83 és a #84 szerkesztői változásai követték. Írható SNAuth-profilon, automatikus felismeréskor is, a [szerkesztő](../client/services/snEditor.ts) közvetlenül az SN Clientet használja. Az egyszerű mentés csak a módosított mezőket küldi. Sorrendmentéskor csak a megváltozott pozíciók íródnak. A törlést, jogosultságokat, verziózást és az eredeti kép tárolását a stock CMS kezeli. Azonos mező két fülön történő felülírásakor az utolsó mentés marad meg. Az egyszemélyes üzemeltetés miatt ez az elfogadott működés, felülírja az eredeti P4 többfelhasználós célját.

Az éles W-listán a cím 1,24 s, a borító 1,42 s mediánnal jelent meg. A #84 után az éles SNAuth-os címmentés hat összehasonlítható mintájának mediánja 413 ms volt (202–863 ms), a mentés jelzésétől a felületi visszaigazolásig. Az utolsó mintában egyetlen SDK PATCH ment ki. Ezek a P5 előtti eredmények. Más műveletekre nem általánosíthatók.

### P5 – Melyik művelethez maradt snapshot?

A [szerkesztői kapcsolat](../client/services/sensenet.ts) már nem indít kiegészítő olvasást egy GET URL-je alapján. A [műveletenkénti leírás](local-editor-prototype.md) tartalmazza a tesztelés lépéseit is.

| Fogyasztó | Mi történik? |
|---|---|
| Látogató és egyszerű SNAuth-szerkesztés | A megjelenítés és a közvetlen mezőmentés nem kér alkalmazás-snapshotot. |
| [ZIP-export](../client/services/timelineExportService.ts) | Egy fejléc és laponként egy bejegyzéslekérés kibontott médiával. Egy közös médiához azonos borítót csak egyszer töltünk le a ZIP készítésekor. Külső képhez az alkalmazás képkiszolgálója kell. |
| [ZIP-import](../client/services/timelineImportService.ts) | A névjegyzékhez csak Id és Name kell. Előkészítéskor és végrehajtás előtt a cél timeline, az érintett médiák és a módosítandó bejegyzések azonosítóit legfeljebb százas csomagokban olvassuk. A mentés a jóváhagyott tervet használja. |
| [Tömeges metaadat-frissítés](../client/services/mediaUpdateService.ts) | A média azonosítója egyszer szerepel az előnézetben. A megjelenített adat és a jóváhagyás azonos válaszból származik. Az importtal együtt kihagyja a képmérethez tartozó HEAD-et és a képleírás beágyazását. A terv ellenőrzéséhez továbbra is kell az aktív kép azonosítója. |
| [Képszerkesztés](../client/services/imageVariantService.ts) | A recept és a piszkozatok párhuzamosan töltődnek. Közzétételkor a kiválasztott forrásokat és a mentett tulajdonost ellenőrizzük. A félbemaradt művelet ugyanazzal az azonosítóval folytatható. |
| Összehangolt szerkesztő, agent API, helyreállítás | A külön kérhető teljes állapot a műveleti tervhez, visszaigazoláshoz és folytatáshoz kell. A korábbi API-fogyasztók alapértelmezésben ugyanazt a teljes választ kapják. |

A további fejezetek az eredeti tervet és a diagnózis idején készült próbákat dokumentálják. A mellékelt Node-próba az eredeti fájl azonosítását a szerkesztési recepttel is ellenőrzi. Az alkalmazás látogatói válasza ezt a receptet már nem kéri le.

## Mit szeretnénk elérni?

A Western Brothers kártyájához a böngésző az SN Client egyetlen `repository.loadCollection` hívásával kérje le az adatokat, majd töltse le a kész WebP fájlt. A cím és a link azonnal használható legyen, amint az adat megérkezik. A látogató egyetlen oldalon se töltsön be szerkesztőt, szerkesztési revíziót vagy mentéshez szükséges jogosultságvizsgálatot.

Javaslom, hogy maradjon a sense/NET, a jelenlegi tartalomfa, a publikus URL-ek és első körben a React. Az első átadható változat a teljes timeline-listát gyorsítsa, a régi montázsokkal és az interaktív generált borítókkal együtt. A keretrendszerről akkor érdemes újra dönteni, ha a közvetlen CMS-olvasás és a szerkesztő leválasztása után is a kliens indítása vagy a kirajzolás a fő költség.

[Nyolc futtatható SN Client-próba](./optimalizalasi-terv-2026-12-15-snclient.mjs) · [Éles W lista](https://timelines.vargajoe.hu/timelines?filter=w) · [Kiinduló PR](https://github.com/VargaJoe/timeline-theories/pull/80)

### Egységesen az SN Clientet használjuk

A látogatói és a szerkesztői nézetben is a projektben használt `@sensenet/client-core` kezelje a sense/NET-hívásokat. A GetContents megfelelője a `repository.loadCollection`, egy konkrét tartalomhoz a `repository.load` használható. A kliens kapja a tartalom útvonalát és az `oDataOptions` objektumot. A `query` CQL-feltételt tartalmaz, a `select`, `expand`, `orderby`, `top` és `skip` a kliens paraméterei. Az alkalmazás ne építsen kézzel OData-címet vagy URL-paramétereket.

A Western Brothers bejegyzései és a hivatkozott médiák egyetlen hívással lekérhetők a timeline útvonala alól.

```js
const { d } = await repository.loadCollection({
  path: '/Root/Content/timelines/Timelines/western-brothers',
  oDataOptions: {
    metadata: 'no',
    query: '+TypeIs:TimelineEntry +Hidden:0',
    select: ['Id', 'Position', 'Name', 'DisplayName', 'MediaItem/Id',
      'MediaItem/Name', 'MediaItem/DisplayName', 'MediaItem/CoverImageBin',
      'MediaItem/CoverImageUrl'],
    expand: ['MediaItem'],
    orderby: ['Position', 'Id'],
    top: 100,
  },
})
const entries = d.results
```

A mellékletet a projekt gyökeréből a `node docs/optimalizalasi-terv-2026-12-15-snclient.mjs` paranccsal lehet futtatni Node 22-vel, a `client` függőségeinek telepítése után. A próba névtelenül, csak olvasásra használja az éles CMS-t. Az 1. próba önmagában méri a W kártyához tartozó két kérést. A többi próba külön ellenőrzés, nem része a lista indulásának.

## Miért ebben a sorrendben?

A mérések az alkalmazás korábbi, snapshotokat használó változatával készültek. A tiszta telepítéshez a kliens React 17-tel kompatibilis routert használ.

| Látogatói út | Mit mértünk? | Mi következik belőle? |
|---|---|---|
| W lista, egy kártya | Három éles Chrome-mérésben a lista GET mediánja 56 ms, az utána indított `snapshots` 2 269 ms. Egy külön éles kérés 4 552 ms-ából 4 359 ms a Netlify-függvényben telt el. | El kell hagyni a második adatlekérést. A gateway helyi visszamérésben 12 CMS-hívást indított egy timeline-hoz. |
| Összes timeline, első 6 | A lista GET 66 ms, a `snapshots` 4 031 ms. Ezután külön indultak a montázsok lekérései. | A generált és a régi borítóhoz is közösen kérjük le az adatokat. |
| Western Brothers részlet | A `lookup` 3 133 ms, a timeline GET 71 ms, a kibontott bejegyzések GET-je 182 ms, utána két `snapshots` 561 és 1 092 ms. Első kép 11,22 s. | A fejléc és a bejegyzések párhuzamosan indulhatnak. A már kibontott médiát nem kell újraolvasni. |
| Médiatár, alapértelmezett első oldal | Hat elem. A lista 525 ms, utána a `snapshots` 2 555 ms. Első kép 5,41 s. | A kártya saját szűk mezőlistát kapjon. |
| They Call Me Trinity, médiaadatlap | Névkeresés, egyetlen elemre `snapshots`, majd `lookup`, végül ID szerinti GET. Első kép 4,91 s. | Már a névkeresés adja vissza a megjelenítéshez szükséges mezőket. |

A W listán kívüli sorok egy-egy friss, anonim asztali Chrome-mintát mutatnak. Az első kép ideje a navigációtól az első betöltött tartalmi képig tart. A médiatár a szűrőt helyi állapotból indítja, a mérési URL `filter=w` paramétere ott nem bizonyít W szűrést. A Netlify napló nem mérte külön a függvényen belüli CMS-hívásokat.

### Már kipróbált egyszerűbb út

A Western Brothers útvonalán lekérdezés nélkül 4 közvetlen gyerek érkezett. A tág részfa-lekérdezés 9 elemet, a szűrt változat 4 szükséges sort adott. Az SN Clienttel a W betűszűrőből és az ismert útvonalról induló próba ugyanazokat az ID-ket hozta. A kétféle lekérdezést a melléklet 1. és 2. példája mutatja.

| Lépés | Eredmény |
|---|---|
| Egy `repository.loadCollection` | Timeline 4291, képtároló 7759, aktív készlet 7760, kiválasztott fájl 7762. |
| Egy `repository.fetch` a CMS által adott fájlcímmel | A fájl `Binary.__mediaresource.media_src` mezőjéből kapott címen az ellenőrzött 800 px-es WebP 47 534 bájt volt. Az SHA-256 egyezett a publikált változatéval. |

Az SN Clienttel három egymást követő, külön Node-folyamatból indított futásban a W adatlekérés 196, 248 és 575 ms volt. **Adat és kép együtt 477, 375 és 966 ms, a medián 477 ms.** A hálózati idő ingadozik, egy korábbi próbában 2 159 ms is előfordult. A mérés a klienshívás indításától a fájl beolvasásáig tart. A JavaScript betöltése, az azonosítás és a kirajzolás külön költség. Az új oldal sebességét a böngészőteszt mutatja majd meg.

**Kliensverzióhoz kötött eltérés.** A telepített `@sensenet/client-core` 4.2.0 az `ODataUrlBuilder.buildUrlParamString` metódusban kihagyja a logikai `false` értéket. A W többszintű lekérdezésénél így csak 2 sor jött meg a 4-ből. A JavaScript-próba a két érintett hívásban az `enableautofilters: 'false'` értéket adja át a kliensnek. Az automatikus szűrők kikapcsolása csak a képtárolók miatt kell. A jogosultságokat továbbra is a CMS érvényesíti. A TypeScript-típus logikai értéket vár. A megvalósítás előtt ellenőrizzük a típushelyes SN Client-megoldást vagy a kliens javítását. A regressziós teszt a négy megfelelő sort ellenőrizze. Ne legyen globális szűrőváltás vagy kézzel összeállított kérés.

## 1. Látogatói út és timeline-lista

### Válasszuk külön az olvasást és a szerkesztést

- A látogatói komponensek csak megjelenítési adatokat kapnak. Ugyanez a működés marad bejelentkezett olvasónál is. A szerkesztő külön betöltött komponens, amelyet az érintett felhasználó szándékos művelete indít.
- Tartsuk meg az alkalmazás konfigurált SN Client-példányát és az aktuális felhasználó munkamenetét. A `client/services/sensenet.ts` fájlban a `readTimelineCards` és `readTimelineCoverReferences` kézzel felépített kérései helyére `loadCollection` kerüljön. A `checkedRepositoryFetch` ma az SDK hívásait is érinti. A látogatói olvasásról válasszuk le az automatikus snapshot- és revízióbetöltést, a meglévő írók ellenőrzéseit tartsuk meg. Ne használjunk `originalFetch` kerülőutat.
- Az eredményt a CMS szűri a hívó jogosultságai szerint. Megjelenítés előtt ugyanarra az elemre ne kérjünk külön Open, Actions, GetSchema vagy revíziós adatot. A lista láthatósági feltételei, a típus, az alkalmazás gyökere és a szülőkapcsolatok továbbra is számítanak. A láthatósági jelző nem ad jogosultságot.
- A böngészés nem várhat a `/capabilities`, `/lookup`, `/snapshots`, írási készenlét vagy félbemaradt feltöltés ellenőrzésére. A menü külön céljainak jogosultsága ne blokkolja az aktuális oldal tartalmát. A publikus út a gateway kiesésekor is működjön.
- Első körben különítsük el a látogatói és az író importokat az `App.tsx`, `services/sensenet.ts`, `services/nativeApi.ts`, `utils/imageLoading.ts` és az oldalmodulok határán. A szükséges közös rész a konfiguráció, a munkamenet, a megszakítás és a képfájl megjelenítése. Ne épüljön új általános CMS-réteg.

### A lista konkrét menete

1. **Először a timeline-okat lapozzuk.** A betű, láthatóság és rendezés a tulajdonosokra vonatkozzon. Név szerint `DisplayName, Id`, időrendben `CreationDate desc, Id` adjon stabil sorrendet. A melléklet 4–5. próbájában a két hatos oldal ID-i és sorrendje egyezett a közvetlen lapozáséval.
2. **A kiválasztott oldalhoz kérjük a kapcsolódó sorokat.** Ismert útvonalon elég a szűrt részfa. A listán a bizonyított beágyazott `Id` és `ParentId` feltételekkel induljunk. A belső `.SELECT:Path` + `InTree` próba itt üres választ adott. A kártyákhoz szükséges szélességeket válasszuk ki, ne legyen rögzített `w800.webp` feltételezés. A példában szereplő 60-as külső korlát csak a próbára vonatkozik. A két ellenőrzött hatos timeline-lapnál `d.__count` mindkétszer 44 volt. A képsorokat is tartalmazó vegyes válasz darabszámából nem következik a timeline-ok száma. A külső lap csonkolását és a további timeline-oldal meglétét egymástól függetlenül kezeljük.
3. **A kapcsolat dönt.** Az `(images)` aktív készletét a tárolt kijelölés adja. Azonos tulajdonos, szülő, generáció és publikált állapot kell. A `ModificationDate` jó változásjelző, de egy későbbi piszkozat nem válik ettől publikálttá. Azonos nevű fájlok közül csak az aktív készletből válasszunk. Régi `_images` tárolónál őrizzük meg a meglévő kiválasztási szabályt.
4. **Csak a látható kép töltődik.** A kártya szélessége, a kijelző pixelsűrűsége és a meglévő interaktív montázs határozza meg a méretet. A CMS által visszaadott bináris címet használjuk. Elmarad a két másik méret HEAD-je, a Base64 és a külön alkalmazási képkérés. Azonnal jelenjen meg a cím és a link, a kép helyét foglaljuk le. Sikertelen kép miatt ne vesszen el a lista.
5. **A régi montázsokhoz egy közös lekérdezés induljon.** A ténylegesen ilyen kártyák azonosítóival, `ParentId` szűréssel, `expand: ['MediaItem']` beállítással, szülő és pozíció szerinti sorrendben. Az első hat timeline-ra egy `loadCollection` 55 bejegyzést adott, mind az 55 médiahivatkozással. Kártyánként legfeljebb négy használható poszter kell. Ha egy hosszú timeline kitölti a válaszlapot, a hiányzó kártyákhoz folytatni kell az olvasást. Ne legyen vakon globális `top: 4`.
6. **Ne töltődjön vissza véletlenül régi vagy privát kép.** A hiányzó, megtagadott vagy csonka válasz nem bizonyítja, hogy a kártya régi típusú. Bizonytalan állapotban maradjon helyőrző. A letöltési címhez csak a konfigurált CMS felé mehet azonosítás. A váltott szűrőhöz tartozó kéréseket szakítsuk meg, a késői eredményeket dobjuk el.

**Nyitott kérdés a megvalósításhoz.** A próba a kiválasztott generációt és a kép épségét a tárolt `Description` alapján ellenőrizte. Ebben a mezőben a poszterszám mellett szerkesztési recept is van. Az SN Client `select` opciója a szövegként tárolt JSON mezőn belül nem tud válogatni. A látogatói kódba ne kerüljön receptfeldolgozás vagy hash-ellenőrzés. Először keressük meg, hogyan kérhető le csak a publikált kép és az interakcióhoz szükséges adat a jelenlegi struktúrából. Ha ez az SN Clienttel nem egyértelmű, Joe-val tisztázzuk a CMS lehetőségeit. A terv nem vezet be új mezőt vagy saját API-t.

## 2. Timeline-részlet és médiatár

| Felület | Tervezett olvasás | Mit hagyunk el? |
|---|---|---|
| Timeline-részlet | Az ismert útvonalról a fejléc és az első bejegyzéslap. Amikor a rendezés ismert, párhuzamosan indulhatnak. A bejegyzésekhez `expand: ['MediaItem']`, csak a ténylegesen használt mezőkkel. | A fejléc `lookup` hívása, a bejegyzés- és médiasnapshotok, a teljes lista bevárása az első sor előtt. |
| Médiatár | Egy stabilan lapozott `loadCollection`. Kártyamezők, cím, típus, műfaj, év, rövid leírás és a borító forrása. Generált méreteknél ugyanaz a csoportos kiválasztás, mint a timeline-oknál. | Külön elemellenőrzés, teljes szerkesztési adatlap, felesleges `CreatedBy` kibontás és kártyánkénti médiaolvasás. |
| Médiaadatlap | A név alapú lekérdezés már az adatlap mezőit adja, a médiakönyvtár megfelelő típusaira szűrve. Két találatig olvasunk, pontosan egy egyezés kell. | Az ID kiderítése utáni újraolvasás, az egyetlen média snapshotja és a külön `lookup`. |
| Keresés, következő oldal, vissza | A szűrés és rendezés a CMS feladata. A bevitelt CQL-literálként kezeljük. Csak az utolsó aktív kérés rajzolhat. A visszatérés őrizze meg a listát, a görgetést és a szűrőt azonos munkameneten belül. | Dupla indulás, elavult válaszok, a már látható lista villogása. |

A 3. példa egy válaszban adta a Western Brothers három bejegyzését és három médiaelemét. A `TimelineEntryService.listTimelineEntries` jelenleg 100-as lapokban az összes bejegyzést összegyűjti. Az olvasónézet már az első teljes, helyesen rendezett lapot kirajzolhatja. A kiadási év, időrend, megjelenési sorrend és kézi pozíció viselkedését teszttel rögzítsük. Ha a rendezéshez kell a fejléc vagy a teljes adatsor, ne mutassunk átmenetileg hibás sorrendet. A sorrend mentése és az export továbbra is teljes adathalmazzal dolgozik.

A ténylegesen látható képek külön kérések. A megismételt médiaazonosítók képét egy nézeten belül egyszer kérjük. Törölt vagy nem hozzáférhető médiánál az engedélyezett bejegyzés maradjon olvasható, a tiltott média adata ne jelenjen meg.

**Kódhelyek.** `pages/TimelineViewPage.tsx`, `services/timelineEntryService.ts`, `pages/MediaLibraryPage.tsx`, `pages/MediaItemViewPage.tsx`, `services/mediaLibraryService.ts`. A relatív útvonalak a `client/` könyvtárból értendők.

## 3. Indulás és navigáció

A jelenlegi `renderApp` csomag körülbelül 1,30 MB, gzip után 359 kB. Az `App.tsx` az összes fő oldalt importálja, a timeline-részlet többek között a ReactQuillt és a drag-and-drop könyvtárat is. Az új olvasási út önmagában nem rövidíti le a letöltésükre fordított időt.

- Az első lista indulásakor csak az oldalváznak és az olvasókomponenseknek kell betöltődniük. A szerkesztő, rendezés, import, export, generálás, helyreállítás és létrehozó oldalak külön, igény szerint betöltött egységek legyenek. A build importlistája és a böngésző hálózati naplója igazolja, hogy egy látogató ezeket nem kapja meg.
- Vizsgáljuk meg a `main.tsx` → `renderApp` egymásra várását és az `AppProviders` indulását. Ha a környezetben a szolgáltató rögzített, használjuk a már létező explicit konfigurációt. Az automatikus felderítéshez a `services/authConfigService.ts` kézi kérését is vizsgáljuk meg, és a `GetClientRequestParameters` műveletet az SN Clienten keresztül hívjuk. A bejelentkezett felhasználó ne kapjon átmenetileg másik fiók vagy anonim nézet adataiból képet.
- A háttér és a navigáció induljon a tartalommal párhuzamosan. Az azonos háttér egy nézetváltáskor ne induljon el minden oldalból külön. Kilépéskor, jogosultság- vagy repositoryváltáskor a korábbi adatok, függő kérések és blob URL-ek érvénytelenedjenek.
- Elsőként a felesleges hívások megszüntetését mérjük. Tartós, felhasználók között megosztott tartalomcache nem része a tervnek. A statikus buildfájlok és a CMS által adott változásjelölt bináris URL-ek saját HTTP-gyorsítótárazása külön ellenőrizhető.

## 4. Egyszerű szerkesztés a CMS képességeivel

| Művelet | Cél |
|---|---|
| Szerkesztő megnyitása | A kiválasztott tartalom szerkeszthető mezői és az adott művelethez tartozó natív jogosultság. Ahol támogatott, egy válaszban az `Actions` kibontásával, különben egy célzott kérésben. Létrehozásnál a szülő és az engedélyezett típusok számítanak. |
| Egyszerű cím- vagy leírásmódosítás | Egy mentési művelet, frissített mezőkkel. A CMS érvényesíti a felhasználó jogosultságát. Csak az érintett sort frissítsük. Ismételt kattintás vagy elveszett válasz ne okozzon dupla írást. |
| Kép publikálása | A méretváltozatok egyszer, szerkesztéskor készülnek. Kizárólag a kész, kiválasztott generáció jelenhet meg. A korábbi borító félbeszakadt mentésnél maradjon elérhető. |
| Több tartalom módosítása | Import, átrendezés, törlés, képaktiválás és agentművelet esetén tételesen vizsgáljuk meg, melyik lépést biztosítja a CMS. Csak a több elemre vonatkozó, bizonyítottan szükséges alkalmazási szabály maradjon meg. |

**A verziókezelés egyszerűsítésének próbája.** Helyi tesztadaton két szerkesztő nyissa meg ugyanazt az elemet. Az egyik mentsen, a másik egy korábbi állapotot próbáljon menteni. Ismételjük meg azonos verzióban mentéssel, eltérő verziózási módokkal, csak a képkijelölés változásával, valamint közben visszavont mentési joggal. A `VersionId`, `ModificationDate` és a CMS tényleges, mentéskor érvényes feltételes írási lehetősége alapján döntsünk. A puszta előzetes dátum-összehasonlítás önmagában nem védi ki a két párhuzamos mentést.

A meglévő egyszerű és összetett írások ma közös koordinációt használnak. Ne vezessünk be melléjük ellenőrizetlen második írót. A szerkesztő első változatában megtartható a jelenlegi mentési út. A saját hash, mentési terv vagy ismétléskezelés csak ott vezethető ki, ahol azonos eredménnyel kipróbáltuk a CMS-megoldást. A szükséges natív művelet bizonytalansága esetén Joe-val tisztázzuk a sense/NET-használatot, mielőtt új rendszert építenénk.

Az [írási koordináció](./m1-native-api.md), a [képpiszkozatok elkülönítése](./cover-draft-isolation.md) és a [megszakadt publikálás folytatása](./pending-cover-publication-recovery.md) külön tesztelendő. Az agent API meglévő külső szerződése külön kompatibilitási feladat.

## 5. Javasolt szállítási sorrend

| Lépés | Önállóan kipróbálható eredmény | Akkor lépünk tovább, ha… |
|---|---|---|
| P0 – Mérési alap | Rögzített látogatói útvonalak, API-hívások, megjelenés és tesztadatok. A #80-as és a develop alap egyeztetése. | Ugyanazon környezetben újra mérhető a jelenlegi működés, a tiszta build sikeres. |
| P1 – Timeline-lista | SN Client `loadCollection`, stabil lapozás, aktív generált kép, URL-es borító és régi montázs. | W és R egykártyás próba, C, All, második oldal, szűrőváltás és vissza működik. Nincs látogatói snapshot, és a kép minősége, elrendezése, interakciója változatlan. |
| P2 – Részlet és média | Timeline-bejegyzések kibontott médiával, karcsú médiatár, egyértelmű névfeloldás. | Az adatlapok elérhetők gateway nélkül is. Hiányzó, tiltott és ismétlődő hivatkozások, könyvek, nagy listák és rendezések tesztjei átmennek. |
| P3 – Indulás | A látogatói buildből leválik a maradék szerkesztői kód. A bejelentkezés és a közös fejléc nem okoz felesleges várakozást. | A hálózati naplóban nincs szerkesztőcsomag a látogatói útvonalakon. Az előző fázishoz képest ténylegesen gyorsul az indulás. |
| P4 – Szerkesztő | Egy egyszerű mezőmódosítás teljes körű próbája, majd külön az összetett műveletek egyszerűsítése. | Két felhasználóval, visszavont joggal, elveszett válasszal és félbehagyott képfeltöltéssel sem vész el adat. |
| P5 – Takarítás | A használaton kívüli automatikus snapshot- és beágyazott képkezelés eltávolítása, dokumentáció frissítése. | Az összes megmaradt hívásnak van azonosított fogyasztója. Az agent, az import és a helyreállítás ellenőrzése sikeres. |

Minden lépés külön ellenőrizhető változatot kapjon. Az új olvasási út elsőként előnézetben fusson, az élesítés külön lépés. Visszaálláskor az előző, ellenőrzött buildet válasszuk. Ne történjen automatikus áttérés másik hitelesítésre vagy korábbi képre egy 403-as válasz miatt. A tervhez nem szükséges éles tartalommigráció.

## Elfogadási feltételek

Az alábbi számok **javasolt célok**, nem mért ígéretek.

| Mérőszám | Cél |
|---|---|
| W és R generált kártya normál betöltése | Egy adatlekérés és egy tényleges kép-GET. Nulla külön kép-HEAD, `snapshots`, `lookup` és `capabilities`. Az oldalváz, az azonosítás és a háttér külön mérendő. |
| Több kártya | Egy tulajdonoslap és szükség szerint egy közös borító- vagy montázslekérdezés megkezdett eredménylaponként. A képek száma a látható, különböző fájlok számával arányos. |
| Timeline-részlet | Egy fejléc, eredménylaponként egy bejegyzéslekérés és a hivatkozott médiák közös képadat-lekérése, külön bejegyzés- vagy médiasnapshot nélkül. |
| Első megnyitás, asztali W | Navigációtól használható címig ≤ 1,5 s medián, betöltött borítóig ≤ 2,0 s medián és ≤ 3,5 s p90. Mobilon első cél ≤ 3,0 s medián a borítóig. |
| Szűrőváltás | Már futó alkalmazásban ≤ 500 ms medián az új lista szövegéig. A kép nem tarthatja vissza a kattintást. |
| Szerkesztés | Olvasáskor nulla szerkesztési kérés. Megnyitáskor legfeljebb egy külön, összesített jogosultsági kérés a szükséges célokra, ahol ezt a CMS támogatja. A tényleges idejét mérjük meg. |

**Mérés.** Előtte és utána azonos látogatói adatokkal, váltott sorrendben, legalább 10 friss és 10 ismételt megnyitással a fő W útvonalon. Külön rögzítsük a mediánt, a p90-et, a hibákat, az első használható linket, az első ténylegesen látható és dekódolt borítót, az LCP-t, a kérésszámot és a bájtokat. Az indulásból külön látszódjon a HTML, JS, azonosítás, az SN Client kérésének első válaszbájtja, kép és kirajzolás. Az összehasonlításnál jegyezzük fel a buildet, hálózatot, nézetméretet, DPR-t és a gyorsítótár állapotát.

**Funkcionális ellenőrzés.** Asztali és mobilnézet, 1×/2× pixelsűrűség, egy és több poszter, régi és új képtároló, több generáció, félkész újabb piszkozat, nulla találat, 100 feletti bejegyzésszám, ékezetes és zárójeles név, keresés, gyors váltás, visszalépés és munkamenetváltás. Anonim, csak olvasó és szerkesztő szerepkörrel külön ellenőrizzük a privát timeline-t, a nem elérhető médiát és a tiltott binárist. Élesben csak olvasó ellenőrzés, írási próba elkülönített tesztadaton.

**Automatizálás.** `npm test`, `npm run test:parity`, `npm run lint`, `npm run build`. A [natív olvasási teszt](../scripts/test-native-read-availability.mjs) továbbra is ellenőrizze a natív ügyfelet. A látogatói nézethez külön teszt utasítsa el a szerkesztői végpontokat, és bizonyítsa, hogy a lista, a részlet és a képek ilyenkor is működnek. A régi működést rögzítő teszteket csak a megfelelő új viselkedés ellenőrzésével együtt változtassuk.

**Első döntés P1 végén.** Ha a kérésszám rendben van, de az oldal még lassú, a mért időbontás alapján döntsünk a következő lépésről. Lassú indulásnál a P3 előrehozható. Ha az összetett CQL drágább, mint két egyszerű, csoportos `loadCollection`, a teljes kártya megjelenési ideje, az adatméret és az egyszerűbb karbantartás döntsön. Az alkalmazás teljes újraírására ebből a mérésből nem következik igény.
