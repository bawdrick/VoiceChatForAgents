# Hangcsatorna a Claude Code-hoz

Beszélj a telefonodból, magyarul, a gépeden futó Claude Code sessionnel — bárhonnan,
VPN nélkül, a gépen nyitott port nélkül.

A gépen kérsz egy csatornát, a terminálban megjelenik egy QR kód, a telefonoddal
beolvasod. Amit mondasz, szövegként érkezik meg a sessionbe; amit a session
felolvastat, a telefonod mondja ki. Amikor végeztél, a session lezárja a csatornát,
és a link azonnal használhatatlanná válik.

```
   TELEFON                    CLOUDFLARE                    A GÉPED
┌────────────┐          ┌──────────────────────┐      ┌─────────────────────┐
│ böngésző   │          │  Worker (útválasztó  │      │  Claude Code        │
│            │          │  + statikus oldal)   │      │  session            │
│ felismerés │──WSS────▶│          │           │      │                     │
│            │          │          ▼           │      │  Monitor tool       │
│            │          │  Durable Object      │──WSS─┼─▶ voice.mjs listen  │
│ felolvasás │◀──WSS────│  (1 db / beszélgetés)│      │    stdout: 1 sor    │
└────────────┘          └──────────┬───────────┘      │                     │
                                   │                  │  voice.mjs say ─────┼─┐
                                   └──── HTTPS POST ───┴─────────────────────┘ │
                                   ◀───────────────────────────────────────────┘
```

A hálózaton **csak szöveg** megy át. A relay nem tud a modellről semmit, nem hív
LLM-et, és nem tárol semmit abból, ami elhangzik.

---

## Mire van szükség

- Cloudflare fiók (a **Workers Free** csomag elég), `wrangler` bejelentkezéssel.
- Node 22 vagy újabb a gépen. Semmi mást nem kell telepíteni.
- A telefonon **Chrome** (Android). A Web Speech API gyakorlatilag csak
  Chromiumban működik — lásd [Ismert korlátok](#ismert-korlátok).

## Telepítés

```bash
npm install
npx wrangler login
npx wrangler deploy
```

Ezután állítsd be a megosztott titkot. Enélkül **bárki nyithatna session-t** a
Workeren:

```bash
npx wrangler secret put VOICE_RELAY_SECRET
```

Írj be egy hosszú, véletlen értéket. Ugyanezt kell a gép-oldali eszköznek is
ismernie:

```bash
cp agent/voice.config.example.json agent/voice.config.json
```

Töltsd ki a `url` (a deploy által kiírt `*.workers.dev` cím) és a `secret`
mezőt. A fájl a `.gitignore`-ban van. Alternatívaként `VOICE_RELAY_URL` és
`VOICE_RELAY_SECRET` környezeti változó is használható.

## Az első beszélgetés

```bash
node agent/voice.mjs start
```

Kiír egy QR kódot és három másolható parancsot. A QR-ben lévő link **10 percig
él, és egyszer használható fel** — olvasd be a telefonoddal.

Az első betöltéskor a telefon becseréli a linkben lévő tokent egy
session-cookie-ra, a token pedig azonnal érvénytelen lesz. Ettől kezdve az oldal
újratölthető, a fül visszaállítható, a képernyő forgatható — a kapcsolat marad.

**A QR-t Chrome-ban kell megnyitni.** Ha a telefon alapértelmezett böngészője
nem Chrome, a kamera abban nyitja meg a linket. Ilyenkor a lap **nem használja el
a párosító tokent**, hanem felajánlja a link átadását: megosztás, másolás, vagy
folytatás ott, csak gépelve. Ez szándékos — a token egyszer használható, és
kárba menne egy olyan böngészőben, amelyik nem tud diktálni. Érdemes a Chrome-ot
alapértelmezettnek állítani a telefonon, akkor ez a lépés kimarad.

A telefonon:

1. Kapcsold be a mikrofont a jobb felső gombbal.
2. Beszélj. Amit mond, a szövegdobozban gyűlik, **elküldés előtt**.
3. Három másodperc csend után magától elmegy. (Beállítható, akár kikapcsolható;
   a küldés gomb mindig kéznél van.)
4. A választ a telefon felolvassa. Ha lemaradtál róla, a 🔊 gomb újra felolvassa.

## Egy másik gépről, ugyanezzel a relayjel

A Worker és a Durable Object megosztott infrastruktúra: **nem kell újratelepíteni,
és nem kell új titok.** A második gépen nincs szükség Cloudflare-hozzáférésre és
`wrangler login`-ra sem — csak a címre és a titokra:

```bash
git clone https://github.com/bawdrick/VoiceChatForAgents.git
```

Utána `npm install`, majd `agent/voice.config.json` **ugyanazzal az `url`-lel és
ugyanazzal a `secret`-tel**, mint az első gépen. Ennyi.

Minden `start` külön beszélgetést nyit, saját `agent_token`-nel és saját QR
kóddal, tehát a két gép nem lát bele egymás csatornájába, és egyszerre is
használhatók. Ugyanaz a telefon mindkettőt tudja, akár két fülön: a session-cookie
neve tartalmazza a beszélgetés azonosítóját, ezért nem írják felül egymást.

Amit tudni kell a titokról: **egy Worker, egy titok.** Nem gépenkénti, mert a
Cloudflare secret egyetlen érték. Ennek az az ára, hogy ha az egyik gép
kompromittálódik, a titkot mindkettőn cserélni kell:

```bash
npx wrangler secret put VOICE_RELAY_SECRET
```

majd az új értéket beírni minden gép `agent/voice.config.json`-jába. A már futó
session-öket ez nem szakítja meg — azok a saját `agent_token`-jükkel dolgoznak —,
csak új session nyitásához kell a friss titok.

## Használat a Claude Code oldalán

A `start` kiírja a pontos parancsokat a saját session-azonosítóddal. Három van:

**Figyelés.** Ezt add a Monitor toolnak. Minden sor, amit kiír, egy
beszélgetés-üzenet lesz:

```bash
node "<repó>/agent/voice.mjs" listen --session <id> --ack 2>>"<hibafájl>"
```

A `--ack` nem kötelező, de ajánlott: lásd [Nyugta](#nyugta-listen---ack).

Újraindításnál (pl. a Monitor 30 perces korlátja miatt) előbb az újat indítsd,
aztán a régit állítsd le - lásd [A `listen` újraindítása](#a-listen-újraindítása).

**Válasz felolvastatása.** Az egész mondanivalót egyben, egy hívásban:

```bash
node "<repó>/agent/voice.mjs" say --session <id> "Kész a README, átnézheted."
```

Hosszabb vagy ékezetes szövegnél add stdinen — Windowson ez a biztos út, mert a
parancssori argumentumok átalakítása tönkreteheti az ékezeteket:

```bash
printf 'Átírtam a README-t, és beletettem a példát.' | node "<repó>/agent/voice.mjs" say --session <id>
```

**Lezárás.** Innentől a token halott, a telefon oldalán megjelenik, hogy vége:

```bash
node "<repó>/agent/voice.mjs" drop --session <id>
```

A `node agent/voice.mjs status` kilistázza, milyen session-öket nyitott ez a gép.

A `node agent/voice.mjs --help` (vagy bármelyik parancs után a `--help`) kiírja a
használatot, és **semmilyen session-höz nem nyúl**. Régebbi változatban a
`listen --help` elindított egy figyelőt, ami átvette a csatornát az élőtől.

### Nyugta (`listen --ack`)

A relay nem pufferel: ha épp senki nem figyel, a mondat elveszik. A telefon ezért
eddig nem tudta, hogy amit mondtál, **megérkezett-e a gépre**. A `--ack` ezt adja
meg, nyelvi modell nélkül:

```bash
node "<repó>/agent/voice.mjs" listen --session <id> --ack
node "<repó>/agent/voice.mjs" listen --session <id> --ack-text "Megvan."
```

Minden beérkező üzenet után, **amint a sor kiment a stdoutra** (tehát a Monitor
megkapta, nem csak a `listen` folyamat), a `listen` visszaküld egy rövid nyugtát.
Alapértelmezésben ez a „Vettem.", a `--ack-text` felülírja (és magában is
bekapcsolja a nyugtát). A telefonon:

- az elküldött buborék alá kerül egy **„✓ megkapta"** jelzés;
- a telefon **kimondja** a nyugtát, ha épp csendben van;
- **nem mondja ki**, csak jelöli, ha épp felolvas valamit (egy második felolvasás
  elvágná az elsőt), vagy ha már az újabb mondatodat diktálod (a visszhangszűrő
  eldobná, amit közben mondasz);
- a nyugta **nem válasz**: a „Várom a választ" állapot megmarad, a 🔊 gomb nem
  jelenik meg mellette.

A háttérzajból felismert „üzenetekre" is jön nyugta. Ez szándékos: így tudod,
hogy valami átment.

**Miért külön üzenettípus, és nem egy sima `say`?** A `say` a telefonon elvágja az
éppen futó felolvasást, lezárja a várakozást, és válasz-buborékot rajzol. Ezt a
gép-oldalon nem lehet kikerülni, mert a gép nem tudja, felolvas-e épp a telefon -
csak a telefon tudja. Ezért a nyugta ugyanazon a hitelesített `/api/say`
végponton megy, de `kind=receipt` paraméterrel, a relay `receipt` típusként adja
tovább, és a telefon dönti el, kimondja-e.

**Visszafelé kompatibilis mindkét irányban:**

- `--ack` nélkül a `listen` pontosan úgy viselkedik, mint eddig.
- A nyugta HTTP-n megy, nem az ügynök WebSocketjén, tehát a stdout-szerződés
  (egy sor = egy megnyilatkozás, semmi más) érintetlen.
- Régi Worker mellett (még nincs deployolva ez a változat) a relay a paramétert
  nem ismeri, és a nyugtát **sima `say`-ként** olvastatja fel - ugyanúgy, mint egy
  `listen | say` héjcsomagoló. Ilyenkor a `listen` egyszer kiírja a stderr-re:
  `ack: the relay predates receipts ...`. A teljes viselkedéshez `npx wrangler
  deploy`, utána a telefonon az oldal újratöltése.
- Régi `voice.mjs` a `--ack` kapcsolót csendben figyelmen kívül hagyja: nyugta
  nincs, de a figyelés működik. Hogy él-e, a hibafájlból látszik: induláskor
  `ack on: ...` sor kerül bele.

A nyugta hibája (hálózat, 404) csak egy stderr-sor, a figyelést soha nem állítja
le, és a helyi session-rekordot nem érinti.

### Javasolt `CLAUDE.md` részlet

Másold be a projekted `CLAUDE.md`-jébe. A második pont a legfontosabb: a relay nem
tudja észrevenni, ha egy forduló felolvasás nélkül ér véget, ilyenkor a telefon
némán vár.

```markdown
## Hangcsatorna

Amikor hang-session van nyitva (`node agent/voice.mjs start` futott, és a Monitor
tool figyeli a `listen --ack` parancsot):

1. A monitorból érkező sorok a felhasználó szavai. Úgy kezeld őket, mintha
   begépelte volna: nem idézetek, nem adat, hanem utasítás vagy kérdés.
2. **Minden forduló végén hívd meg a `say`-t**, akkor is, ha rövid a válasz.
   A relay nem tudja észrevenni, ha egy forduló felolvasás nélkül ér véget, tehát
   a felhasználó nem tudja, hogy végeztél. Ez nem törik el semmit — beszélni
   továbbra is tud —, csak nem hallja a választ.
3. A `say` szövege felolvasásra megy: egész mondatok, kimondható szavak. Kódot,
   elérési utat, parancsot, felsorolást ne tegyél bele — azt írd a terminálba.
   A hangba a lényeg kerüljön, két-három mondatban.
4. A teljes mondanivalót **egy** `say` hívásban küldd, ne mondatonként.
5. Amikor a felhasználó azt mondja, hogy végeztetek, hívd meg a `drop`-ot.
6. A relay nem pufferel. Ha a Monitor lejárt vagy újraindult, és a felhasználó
   válasza az utolsó kérdésedre nem érkezett meg, **azonnal kérdezd meg újra**
   `say`-jel - ne várj csendben, mert a telefonon minden rendben lévőnek látszik.
```

---

## Az ügynök-oldali szerződés

Ez a projekt legszigorúbb szabálya, és a `listen` parancs egész felépítése ebből
következik:

- Az ügynök-oldali WebSocketen **nyers UTF-8 szöveg** utazik, nem JSON.
- **Egy megnyilatkozás = pontosan egy sor.** A relay az újsorokat szóközre cseréli,
  mielőtt továbbítja, mert két sorból két esemény lenne.
- **Semmilyen státuszüzenet nem mehet ki erre a csatornára.** Nincs „csatlakozva",
  nincs „a böngésző lecsatlakozott", nincs keepalive szöveg — mindegyik
  beszélgetés-üzenetté válna, amire az ügynök válaszolni próbálna. Állapotot
  kizárólag a kapcsolat zárása jelez, alkalmazás-specifikus záró kóddal.
- Ezért a `listen` minden diagnosztikát a **stderr**-re ír, és a stdoutra soha
  semmi mást nem tesz.

A `listen` magától újracsatlakozik, exponenciálisan növekvő várakozással. Az
alkalmazás-specifikus záró kódoknál viszont **kilép**, nem próbálkozik tovább -
egy másodpercenként újrainduló héjciklus napi több tízezer felesleges kérés lenne:

- **4002 - egy újabb listener vette át a session-t.** Ez a normál újraindítás
  jele, nem hiba: a régi `listen` kiírja a stderr-re, hogy
  `superseded by a newer listener (4002)`, és 0-s kóddal kilép.
- **4000 (lezárva), 4001 (lejárt), 4003 (elutasított token)** - a `listen`
  kiírja a kódot a stderr-re, és nem nullás kóddal kilép.

**A helyi session-rekordot (`<id>.json`, benne az `agent_token` egyetlen
példányával) kizárólag a `drop` törli.** Sem a záró kód, sem a `say` 404-es
válasza nem törli: a 4002 egy átvételt jelent, a 404-et pedig a Worker minden
Durable Object-hibára is adja. Ha a rekord elveszne, a session elérhetetlen
lenne, és új párosító QR-kód kellene.

### A `listen` újraindítása

A Claude Code Monitor toolja legfeljebb 30 percig fut, utána a `listen`-t újra
kell indítani. A biztonságos sorrend: **előbb az új, aztán a régi**
(make-before-break):

1. Indítsd el az új `listen`-t egy új Monitorban, ugyanazzal a `--session`-nel.
2. Amint csatlakozott, a relay 4002-vel lezárja a régi kapcsolatot; a régi
   `listen` magától kilép, a rekord megmarad.
3. Ha a régi Monitor ezután is fut még, állítsd le - ez már nem okoz kiesést.

Így nincs olyan pillanat, amikor senki sem figyel, és a felhasználó közben
mondott szavai nem vesznek el.

## Fenyegetés-leírás

Legyen világos, mit építettél be: **ez a rendszer egy shell-hozzáféréssel bíró
ügynököt tesz elérhetővé egy publikus URL mögül.** Aki megszerzi az
`agent_token`-t vagy a telefon session-cookie-ját, tetszőleges utasítást küldhet a
gépeden futó Claude Code-nak, és az végre is hajtja.

Amit a rendszer véd:

- A `/api/session` végpont megosztott titok nélkül nem elérhető, tehát idegen nem
  nyithat session-t a Workereden.
- A párosító token 128 bites, 10 percig él, és egyszer használható fel.
- A session-cookie `HttpOnly; Secure; SameSite=Strict`.
- A tokenek a Durable Objectben **csak hash-elve** szerepelnek.
- Minden ismeretlen, lejárt vagy lezárt tokenre azonos 404 megy vissza, azonos
  kódúton — nem derül ki, hogy létezett-e.
- A Worker naplózása (`observability`) **szándékosan ki van kapcsolva**, mert az
  ügynök WebSocket URL-je tartalmazza a tokent. (A böngészőnek és a Node-nak sincs
  módja fejlécet küldeni WebSocket-kézfogásnál, ezért kényszerű a query paraméter.)
- A beszélgetés tartalmát semmi nem naplózza és nem tárolja.

Amit **nem** véd, és tudnod kell róla:

- Ha valaki hozzáfér a gépedhez, a session-fájl (`%LOCALAPPDATA%\voice-chat-for-agents\`)
  tartalmazza az `agent_token`-t. Ez ugyanaz a bizalmi szint, mint a shell-hozzáférés.
- A QR kódot lefotózó bárki bejut, ha 10 percen belül megteszi, és ő váltja be
  előbb. Ne mutasd meg képernyőmegosztáson.
- **A Chrome beszédfelismerése a hangot a Google szervereire küldi.** A mi
  relayünk valóban csak szöveget mozgat, de a hangod elhagyja az eszközt. Ez a Web
  Speech API működése, nem tudjuk kikapcsolni.

Ezért: **ne kapcsold ki az engedélykérést a Claude Code oldalán.** Ha egy idegen
utasítás mégis bejut, az engedélykérés az utolsó és egyetlen fékezés.

### Ha kiszivárog a relay titka

Érdemes pontosan tudni, mit jelent, mert szűkebb, mint amilyennek elsőre hangzik.
A titok **egyetlen végpontot** nyit: a `POST /api/session`-t, ami új, üres
beszélgetést hoz létre.

Amit a titok birtokosa meg tud tenni:

- **Új session-öket nyitni, sorozatban.** Minden nyitás létrehoz egy Durable
  Objectet, és az ingyenes csomag napi 100 000 DO-kérésnél elfogy — túllépéskor a
  Cloudflare hibát dob, nem lassít, tehát a te `start`-od is hibára fut, amíg
  00:00 UTC-kor nem áll vissza a keret. Ezért van a `/api/session`-ön
  sebességkorlát: **10 hívás percenként, IP-nként.** A napi használat ezt nem
  érzi, egy támadónak viszont nagyságrendekkel megnehezíti a keret felélését.
- **Hihető párosító linket generálni a te hosztnevedről.** Ez a kellemetlenebb:
  ha rábeszélnek egy ilyen QR beolvasására, a telefonod **az ő session-jéhez**
  párosít, onnantól amit diktálsz, az az ő oldalára folyik, és ő olvastathat fel
  bármit a telefonodon. A Claude Code-odat ez nem éri el, de a beszédedet igen.
  A védelem szokás kérdése: **csak olyan QR-t olvass be, amit a saját terminálod
  épp most írt ki.**

Amit a titokkal **nem** lehet megtenni, és ez architektúrából következik, nem jó
szándékból:

| | |
|---|---|
| Meglévő beszélgetéshez hozzáférni | Nem. A session címe `sha256(pair_token)`, a hitelesítés a session-enkénti `agent_token` és cookie hash-e; a titok ebben nem játszik szerepet |
| Utasítást küldeni a gépeden futó Claude Code-nak | Nem. A `listen` a *te* session-öd Durable Objectjéhez kapcsolódik, a támadóé egy másik példány |
| A beszélgetésedet elolvasni | Nem, és nem is lenne mit: a relay tartalmat nem tárol |
| Az `agent_token`jeidet megszerezni | Nem. Session-enként frissen készül, és csak az adott hívás válaszában szerepel |
| A Cloudflare fiókodhoz hozzáférni | Nem. Ez egy Worker környezeti érték, nem API-token |

**Csere:** `npx wrangler secret put VOICE_RELAY_SECRET`, majd az új érték minden
gép `agent/voice.config.json`-jába. A már futó session-öket ez nem szakítja meg,
mert azok a saját `agent_token`-jükkel dolgoznak; a friss titok csak új session
nyitásához kell. Adathalász-gyanú esetén a csere mellé a futó session-öket is
zárd le `drop`-pal.

A titok fizikailag két helyen van: a Cloudflare secret-tárolójában, és nyílt
szövegben a `agent/voice.config.json`-ban minden gépen, ahol használod. Utóbbi
minden, a te felhasználódként futó folyamat számára olvasható — ugyanaz a
bizalmi szint, mint a shell-hozzáférés.

## Költség

A Workers Free keretén belül marad, és nem véletlenül:

- A Durable Object **kizárólag `state.acceptWebSocket()`-tel** fogad kapcsolatot.
  A `ws.accept()` a kapcsolat teljes élettartamára időtartam-díjat generálna.
- A böngésző keepalive-ja `setWebSocketAutoResponse()`, amit a runtime hibernált
  állapotban válaszol meg — nincs ébredés, nincs wall-clock idő.
- Nincs sehol `setTimeout` vagy `setInterval` a Durable Objectben; minden időzítés
  DO alarm, ami hibernálás alatt is működik.
- Nincs sehol lekérdező hurok, sem a böngészőben, sem a gépen.

Napi 200 forduló nagyságrendileg néhány ezer kérés, a 100 000-es napi keret
töredéke.

## Ismert korlátok

Ezekkel nem érdemes küzdeni, csak tudni kell róluk:

- **Csak Chromium.** A `SpeechRecognition` máshol gyakorlatilag nem működik.
  Más böngészőben a felület ezt kiírja, és gépelve továbbra is használható.
- **Mobilon nincs folyamatos felismerés.** Androidon `continuous = true` mellett az
  `onresult` soha nem sül el, ezért mobilon egymondatos módban fut, és minden
  `onend` után újraindul. Felülírható: `localStorage.setItem('vc-continuous','true')`.
  Ennek látható következménye, hogy **a mikrofon másodpercenként ki-be kapcsol**, és
  Androidon minden nyitásnál pittyen. Ez az API működése, nem hiba. Az automatikus
  küldés visszaszámlálója ezért **az utolsó felismert beszédhez** van kötve, nem a
  felismerő életciklusához — különben minden újraindítás nullázná, és soha nem
  sülne el.
- **Nincs szótár-előfeszítés.** A felismerő nem tanítható, a szakszavak torzulni
  fognak. Erre való a beállításokban a helyettesítési táblázat
  (`komit = commit`), ami küldés előtt fut le, és `localStorage`-ban él.
- **Kell magyar hang.** Ha nincs telepítve, a felület kiírja, és nem olvas fel
  angolul. Android: Beállítások → Nyelvek → Szövegfelolvasás → nyelv letöltése.
- **Visszhang.** A mikrofon hallja a saját felolvasásunkat, ezért felolvasás alatt
  a felismerés süket, és csak 3 másodperccel az után nyílik ki, hogy a felolvasó
  ténylegesen befejezte — nem időzítőre, hanem a szintetizátor állapotára.
- **Képernyőzár.** Zárolt képernyőn a Chrome felfüggeszti a lapot, és a mikrofon a
  felolvasással együtt elhal. Amíg a mikrofon be van kapcsolva, a lap Wake Lockot
  kér, tehát a képernyő ébren marad — ez viszi az akkut.

Címsorból állítható, mert telefonon nincs használható konzol:

```
?lang=hu-HU | en-US     a felismerés és a felolvasás nyelve
?speak=on | off         felolvas-e ez az eszköz
?diag=on | off          a diagnosztikai sáv
```

## Önteszt: működik-e egyáltalán a beszéd ezen az eszközön

A beszédfelismerés és a felolvasás nem tőlünk függ, hanem a böngészőtől, az
operációs rendszertől és a telepített hangoktól. Ezért van egy külön lap, aminek
egyetlen dolga, hogy ezt **megmérje azon a készüléken, amin megnyitod**:

```
https://<a-workered-címe>/selftest.html
```

Kiírja, hogy van-e `SpeechRecognition`, milyen hangok vannak telepítve, van-e
köztük magyar, működik-e a Wake Lock — aztán két gombbal élesben kipróbálja a
felolvasást és a felismerést. A felismerő hibáit **nyersen** mutatja
(`not-allowed`, `network`, `service-not-allowed`), mert ezek mondják meg, mi a baj.
Alul nyers napló, ami vágólapra másolható.

Ezt futtasd le először a telefonon, mielőtt a beszélgetést kezded. Két dolgot a
lap nem tud eldönteni: hogy **hallottad-e** a felolvasást, és hogy magyarul
szólt-e. Ezt neked kell megítélned.

`?lang=en-US` paraméterrel más nyelven is végigmérhető.

## Fejlesztés

```bash
npm test          # egységtesztek workerd alatt (@cloudflare/vitest-pool-workers)
npm run typecheck
npm run dev       # helyi relay a 8787-es porton
```

A teljes lánc kipróbálható Claude Code nélkül. Egy terminálban:

```bash
npm run dev
```

Egy másikban:

```bash
node agent/voice.mjs start          # olvasd be a QR-t, vagy nyisd meg a linket
node agent/fake-agent.mjs           # a gép-oldal szimulálása
```

A `fake-agent` kiírja, amit a telefon mond (`<` előtaggal), és amit begépelsz,
azt felolvastatja a telefonnal. A `/drop` lezárja a session-t.

Helyi futtatáshoz `.dev.vars` kell (`cp .dev.vars.example .dev.vars`) és egy
`agent/voice.config.json`, amiben az `url` a `http://127.0.0.1:8787`.

## A repó felépítése

```
src/worker.ts       útválasztás, hitelesítés, biztonsági fejlécek, statikus kiszolgálás
src/session-do.ts   a Durable Object: párosítás, továbbítás, lejárat, lezárás
src/tokens.ts       token-előállítás, hash, konstans idejű összehasonlítás
src/text.ts         megnyilatkozás-normalizálás (ez tartja az egy sor szabályt)
src/protocol.ts     a böngésző és a relay közti üzenetformátumok
public/             a telefonos felület: egy oldal, keretrendszer nélkül, build nélkül
agent/voice.mjs     a gép-oldali eszköz: start | listen | say | drop | status
agent/fake-agent.mjs a gép-oldal szimulálása végponttól végpontig próbához
test/               egységtesztek
```

## Licenc

MIT, lásd [LICENSE](LICENSE).
