# Timeline Theories – saját listák és önálló AI-szerkesztés

2026. december 29. · Javasolt ütemezés az M1 és a P0–P5 optimalizálás után

A cél, hogy egy saját listát az ötlettől a megosztható nézetig el lehessen készíteni kézzel vagy egyetlen, az asszisztensnek adott megbízással. Később bármelyik szerkesztő ott folytathassa, ahol a másik abbahagyta. A lista tartalma, sorrendje és megjelenítése külső szolgáltatások nélkül is használható maradjon.

## Miből indulunk ki?

- Már van listaszerkesztés, médiatár, borító, sorrendmentés, listaoldal és közvetlen link. A mű a `MediaItem`, a listán belüli előfordulása a `TimelineEntry`. Ugyanaz a mű kétszer is szerepelhet eltérő megjegyzéssel.
- Az [M1 API](m1-native-api.md) és a [műveletenkénti tesztek](m1-verification.md) adják az asszisztens alapját. A következő bizonyíték egy önállóan elvégzett, később folytatható szerkesztési feladat.
- A [teljesítményprogram](optimalizalasi-terv-2026-12-15.md) lezárult. A továbbiakban regressziót mérünk. A látogató ne töltsön szerkesztői állapotot, egy egyszerű címmentés maradjon egy SN Client-módosítás. A böngészőben SNAuth, a háttérben gyári SenseNet marad.
- A [korábbi funkcióaudit](feature-status-audit-2026-10-14.md) a részletes ötletlista. Az itt megadott sorrend az irányadó. Az M2 két részre válik, az M3–M6 számozása megmarad.

## M2A – Egy teljes lista egy megbízásból

**Első próba helyben, az elkülönített M0 környezetben**

> Készíts „Hétvégi filmklub” címen hatalkalmas listát a megadott öt filmből. Az elsőt a végén nézzük újra, más szempontból. Írj rövid bevezetőt és alkalmanként egy-egy megjegyzést, adj borítót, majd küldd vissza a szerkesztői linket. Maradjon piszkozat.

Legyen a tesztben már létező és új mű is. A második megbízást friss munkamenet kapja meg pusztán a listalinkkel és az új kéréssel.

> Cseréld meg a második és a harmadik alkalmat, módosítsd az utolsó megjegyzést, és ellenőrizd a borítót.

1. Az asszisztens a [meglévő klienssel](../scripts/m1-client.mjs) azonosítja a célrendszert, a műveleteket és a ténylegesen elérhető tartalmat. A tulajdonostól kapott, visszavonható hozzáférést használja. Az alkalmazás műveleti köre és a CMS-ben elérhető tartalom külön ellenőrzendő.
2. Megkeresi a műveket, újrahasználja az egyértelmű találatokat, a hiányzókat a megadott adatokból létrehozza. Két azonos című műnél év vagy más azonosító alapján pontosít. Csak feloldhatatlan kétértelműségnél kérdez.
3. Az API meglévő előnézetével és végrehajtásával elkészíti a listát, a hat előfordulást, a sorrendet és a borítót. Az engedélyezett lépésekhez nincs műveletenkénti emberi jóváhagyás. Külső kép nélkül a generált borító is megfelelő.
4. Visszaolvassa az eredményt, összeveti a megbízással, majd megadja a linket, a változásokat és az esetleg elmaradt lépéseket. A második feladatnál a listából indul ki, a két azonos filmelőfordulást külön azonosítja.

**Mikor kész?**

- Öt különböző mű, hat előfordulás, a helyes sorrend és hat külön megjegyzés látható az SNAuth-tal megnyitott szerkesztőben. A második módosítás az első megjegyzést és más listákat érintetlenül hagyja.
- Egy megszakított mentés után az eredeti művelet azonosítójával, kulcsával és eredményével folytatható a munka. Nincs hetedik elem. Bizonytalan eredménynél először visszaolvasunk. Azonos szövegű új kérésből nem következik automatikusan, hogy ismétlés történt.
- A piszkozat láthatóságát kijelentkezve a katalógusban és közvetlen linken is ellenőrizzük. Az `IsVisible` mező önmagában nem hozzáférési garancia. Ha az adott környezetben a kért elrejtés nem biztosítható, az asszisztens ezt még az írás előtt jelzi. Nyilvános próbához külön erre kijelölt tesztlista kell.
- A teljes feladat Trakt-kulcs és Trakt-hívás nélkül lefut. Rögzítjük a kézi beavatkozásokat, a futásidőt, az alkalmazás és a SenseNet kéréseit külön, valamint a megmaradt hiányokat.

**Első fejlesztési egység** – a fenti próba megismételhető bemenete, rövid használati útmutató az asszisztensnek és ellenőrizhető eredmény. Először a jelenlegi API-val futtatjuk. Csak a próbán igazolt akadályokat javítjuk. Az éles próba külön kijelölt listával és kifejezett felhatalmazással következhet.

**Az oldal kezelése már az M2-ben elkezdődik.** Az asszisztens kérésre áttekinti az elérhető katalógust, felsorolja az üres listákat és a hiányos leírásokat, majd a megbízásban kijelölt listákon pótolja a leírást. Az eredményben felsorolja, mi változott, és mekkora állományt látott. Ezzel már a tömeges szerkesztés előtt kipróbálható a több listát érintő munka.

## M2B – Kézi listakezelés és olvasói nézet

| Feladat | Elfogadási feltétel |
| --- | --- |
| Létrehozás és karbantartás | Cím, leírás, borító, keresés a médiatárban, új mű felvétele, átrendezés és egyetlen előfordulás eltávolítása telefonon is elvégezhető. A közös mű és a többi listája megmarad. |
| Listák megtalálása | Az ABC-szűrés mellett címrészlet alapján is kereshető a teljes elérhető állomány. A találat linkelhető, visszalépéskor megmarad a szűrő. |
| Megjelenítés | A szerkesztett sorrend az alap a normál listán. Váltható a történet szerinti és a megjelenési sorrend. A meglévő kiadói sorozatok alapnézete megmarad. |
| Megosztás | A választott nézet közvetlen linkje új böngészőben is ugyanazt a sorrendet adja az arra jogosult olvasónak. A mobilnézetben látszik a cím, a borító és az adott előfordulás megjegyzése. |
| Közzététel | „Tedd közzé a kijelölt listát, és küldd el az olvasói linket.” Az asszisztens kijelentkezve ellenőrzi a listát és a képet. Ha a jelenlegi CMS-jogokkal vagy API-val ez nem lehetséges, pontosan megjelöli az elakadt lépést. A próba csak működő nyilvános linkkel sikeres. |
| Ember és asszisztens közötti átadás | Az asszisztens folytat egy kézzel létrehozott listát, majd a szerkesztő kézzel módosítja. Mindkét oldal ugyanazokat az előfordulásokat és mentett sorrendet olvassa vissza. |

**A sorrend szabályai a próbához** – a nézetváltás csak olvasás. A kézi sorrend alapja a `Position`. A történeti nézet a `ChronologicalDate` értékeit használja. Megjelenés szerint teljes, egyértelmű `ReleaseOrderPosition` esetén azt követjük, egyébként a mű megjelenési dátumát vagy évét. Azonos évben az évpontosságú tételek a pontos dátumok után, az ismeretlenek a lista végén állnak. Egyezésnél a kézi sorrend, majd az előfordulás azonosítója dönt. A sorrend a teljes listára érvényes lapozáskor is. Külön próba kell hiányos dátumokra, ismétlődő műre és több oldalnyi elemre.

## M3–M6 – A következő termékfunkciók

Minden sorhoz tartozik egy kézi és egy asszisztenssel végigvitt példa. A sorrend javaslat, a későbbi részleteket az előző próba tapasztalatai határozzák meg.

| Szakasz | Mit kap a felhasználó? | Mivel igazoljuk? |
| --- | --- | --- |
| **M3 – Több lista és a teljes katalógus kezelése** | Másolás önálló sorrenddel, csoportos módosítás, címkék, listák közti hivatkozások. Az asszisztens áttekinti az elérhető listákat, jelzi a hiányzó borítókat és a feloldhatatlan hivatkozásokat. | „Készíts rövid változatot a listámból a választható részek nélkül.” Az eredeti változatlan, a művek közösek. Egy külön karbantartási kérés csak a kijelölt listák hiányzó borítóit pótolja. A nem olvasható tartalmat nem törli. |
| **M4 – Összetett idővonalak** | Könyvek, filmek és sorozatok közös történeti ívei, választható szálak, több forráslistából összeállított nézet. | Két forrásból összeállítható egy közös nézet. Látható az elemek eredete, a szándékos ismétlés megmarad, a szűrés nem írja át a forrásokat. |
| **M5 – Adatminőség és hordozhatóság** | Hiányos adatok célzott pótlása, lehetséges duplikátumok felülvizsgálata, önállóan átvihető export. | Eltérő helyi azonosítókkal rendelkező üres tesztkörnyezetben visszaáll a lista, a média, a borító, az ismétlődés és a sorrend. A jelenlegi helyi médiaazonosítós ZIP önmagában ehhez kevés. |
| **M6 – Személyes követés** | Saját nézési és olvasási előzmények, haladás, értékelés és folytatás. | „Jelöld megnézettnek az első két alkalmat, mi jön most?” A személyes állapot megmarad, a nyilvános lista és mások nézete változatlan. |

## Trakt – utolsó, opcionális döntés

Az M2A-ban egyetlen függőséget oldunk fel. A [metaadat-kereső](../client/api/providers.mjs) alapértelmezett forrásai között jelenleg ott van a Trakt. Az automatikus keresésből és tartalék próbálkozásokból ki kell hagyni a felületen és az API-n is. Ezt forráspreferencia nélküli kéréssel és a kimenő hívások ellenőrzésével igazoljuk. Kézi adatbevitellel és meglévő médiával más szolgáltatók kiesésekor is elkészíthető egy lista.

A meglévő, kifejezetten választott import egyelőre marad. A már átvett listák, azonosítók, képek és kézi módosítások megőrzendők. Nincs tervezett újraszinkronizálás, hitelesítési fejlesztés vagy új Trakt-funkció. Egy későbbi kivezetési döntés előtt fel kell mérni a kizárólag külső hivatkozással elérhető képeket és adatokat, majd ellenőrizni a mentést és a visszaállítást. A kivezetés külön döntés.

## Közös technikai keretek

- A látogatói olvasás és a kézi szerkesztés a meglévő SN Client útvonalakon marad. Az asszisztens az alkalmazás `/api/v1` műveleteit használja. A böngésző a végeredmény ellenőrzésére szolgál. Új API-réteg vagy saját SenseNet-bővítmény nincs betervezve.
- A jogosultságokról és verziókról a gyári CMS dönt. A már elérhető mezőket használjuk. Új mezőt vagy típust csak konkrét, meglévő adatokkal nem teljesíthető feladat indokolhat.
- Az önálló oldalkezelés a felhatalmazás szerinti tartalmi munkát jelenti. A nyilvánosság módosítása, közös média törlése vagy nagyobb tömeges átírás csak erre kiterjedő megbízással történhet. A környezet, a hozzáférések és a szoftver kiadása a tulajdonos kezében marad.
- Minden fejlesztési egység végén helyi ellenőrzés, reprodukálható példa, PR és kódellenőrzés következik. A mérésben külön szerepel a látogatói betöltés, a kézi mentés és az összetett asszisztensfeladat. A tulajdonos merge-el és publikál.
