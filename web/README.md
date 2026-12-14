# AMSKY Viewer (web)

Statická webová aplikace (React + Vite + TypeScript) pro senzory AMSKY.
Běží celá v prohlížeči, nemá žádný backend. Produkční adresa:
**https://viewer.amsky.astrometers.eu**

| Záložka | Co dělá |
| --- | --- |
| **Home** | Úvodní stránka (výchozí, adresa bez parametrů): co je AMSKY02, odkazy na Astrometers, produktovou stránku (koupě), dokumentaci, Python software a zdrojový kód. Políčko pro vložení odkazu na archiv a seznam naposledy otevřených dat; připnuté (☆) zůstávají v seznamu natrvalo. |
| **Live** | Připojí se k senzoru přes USB (Web Serial), ukazuje aktuální hodnoty, teplotní mapu oblohy z obou senzorů a grafy od připojení. Záznam lze stáhnout jako HDF5. Součástí je konzole pro příkazy (`config_show`, `set …`). Místo sériového portu umí číst i HTTP API Python vieweru (`amsky-viewer --api`, výchozí `http://localhost:8080/data.json`) — hodí se, když port drží logger. |
| **Archive** | Prohlíží hodinové HDF5 logy z adresáře na webu. Adresu adresáře zadává uživatel; naposledy použité zdroje se pamatují a dají se připnout. |
| **Files** | Otevře HDF5 logy z disku (přetažením nebo výběrem). Soubory se nikam neodesílají. |

## Požadavky na prohlížeč

Živé připojení potřebuje **Web Serial API** — Chrome, Edge nebo Opera na
počítači, a stránku načtenou přes HTTPS (nebo z `localhost`). Firefox a Safari
sériový port neumí; archiv a soubory v nich fungují. Na Linuxu musí mít
uživatel přístup k portu (`sudo usermod -aG dialout $USER`).

Port může mít otevřený vždy jen jeden program — před připojením z webu zavřete
`amsky-viewer` / `amsky-cli` (a naopak).

## Archiv

Zdroj je adresa složky, kterou webový server vypisuje jako seznam souborů
(Apache/nginx autoindex), např. `https://example.org/meteo/stanice/AMSKY02/`.
Soubory se musí jmenovat `<cokoli>_YYYYMMDD_HH.h5` (čas v UTC), jak je vytváří
`amsky-viewer --log`. Když složka sama žádné `.h5` neobsahuje, projdou se její
podsložky.

Server musí stránce povolit čtení hlavičkou CORS, pro Apache např.:

```apache
Header set Access-Control-Allow-Origin "https://viewer.amsky.astrometers.eu"
```

Výběr času:

- **Dny s daty** — pás posledních 14 dní; proužek ukazuje, kolik hodin má data.
  Šipky ‹ › u data skáčou na předchozí / další den s daty.
- **Časová osa hodin** — klik vybere hodinu, tažení nebo Shift+klik rozsah,
  Ctrl/⌘+klik přidá či odebere jednu hodinu. *Earlier / Later* posune výběr
  o jeho délku (přes půlnoc i mezery v datech), *Latest* skočí na nejnovější
  hodinu. Klávesy `[` `]` posouvají hodiny, `{` `}` dny. Při změně dne
  zůstanou vybrané stejné hodiny.
- Prázdné soubory (0 B podle výpisu adresáře, nepovedený upload) jsou na ose
  šrafované červeně a přeskakují se.

Nejdřív se z každého vybraného souboru načte jen **náhled** přes HTTP Range
(worker `src/lib/h5preview.worker.ts`): struktura souboru, všechny malé řady
(grafy jsou hned kompletní) a z map oblohy jen poslední snímek — asi 1 MB
z 20 MB hodinového souboru. Všechny snímky se stáhnou tlačítkem *Load all
frames*, nebo automaticky se zaškrtnutým *Always load all frames*. Když server
Range nepodporuje (nebo ho nepovolí CORS), stáhne se rovnou celý soubor.

Celé soubory se stahují nejvýš čtyři najednou s ukazatelem průběhu. Data se
zobrazují průběžně, jak přibývají, a výběr lze kdykoli změnit — rozběhnuté
stahování se zruší (*Stop* ponechá to, co se stihlo načíst).

Mapa oblohy je nahoře, pod ní grafy. Ve výchozím stavu je v projekci
*All-sky calibrated*; vedle mapy jsou statistiky snímku (střed, min, max,
průměr) a ovládání škály. Přehrávač (čas, Play, posuvník snímků, rychlost)
je přichycený ke spodní hraně okna.
Rozsah barevné škály má rychlá tlačítka *Frame min–max* a *Recording*,
*Save range* uloží aktuální rozsah jako předvolbu. Projekce, paleta, ruční
rozsah i předvolby se pamatují v prohlížeči.

Konkrétní pohled lze sdílet odkazem — parametry `view`, `src`, `date`, `mode`
(`night` = poledne–poledne) a `files`. Seznam zdrojů a nastavení zobrazení se
ukládají jen do `localStorage` prohlížeče.

## Formát HDF5

Čtení i zápis odpovídají `HDF5Logger` v `sw/amsky_viewer.py`:

```
/sky<N>/     data (n × řádky × sloupce, float32), time (int64 ns), temp
/cloud<N>/   tl, tr, bl, br, center, vdd, time
/light<C>/   all, ir, gain, expo, time   (+ lux, sqm u záznamů z webu)
/hygro/      temp, hum, time
```

Kalibrace geometrie all-sky je atribut kořene `allsky_calibration` (JSON `{klíč: hodnota}`
se stejnými klíči jako firmware, viz níže).

Čtou se i starší logy (`/sky`, `/light` bez indexu, mapa 16×12). Záznam stažený
z webu navíc nese `lux` a `sqm` tak, jak je spočítal firmware; u logů bez nich
se lux a SQM přepočítávají z raw hodnot (`src/lib/light.ts`).

### Mapa oblohy

Nad mapou je přepínač **Sensor grid / All-sky simple / All-sky calibrated**. All-sky
promítne oba snímky do kruhu oblohy (poloměr ∝ zenitová vzdálenost) s kružnicemi výšek,
světovými stranami a obrysy zorných polí; tooltip pod kurzorem ukazuje výšku, azimut a
zdrojové pixely. Kalibrační konstanty (překryv ~18°, azimut, model čočky, montáž a
zamíření senzorů) drží zařízení v EEPROM a posílá je zprávou `$ALLSKY`; v archivu se berou
ze záznamu. Panel **Geometry…** je umožňuje upravit a při připojení přes USB zapsat do
zařízení (`allsky_set …`, `allsky_save`). Bez zařízení a bez kalibrace v záznamu platí
hodnoty uložené v prohlížeči.

## Vývoj

```bash
cd web
npm install
npm run dev        # http://localhost:5173
npm test           # jednotkové testy (vitest)
npm run build      # typová kontrola + produkční build do dist/
```

Bez hardwaru lze živý pohled vyzkoušet zdrojem **Simulator**.

Archiv `space.astro.cz` povoluje CORS jen produkční doméně. Vývojový server
proto přeposílá cestu `/meteo`, takže lokálně lze jako zdroj zadat
`http://localhost:5173/meteo/svakov/AMSKY02/`.

## Nasazení

Workflow `.github/workflows/deploy-viewer.yml` při pushi do `main` (změny ve
`web/`) spustí testy, build a nasadí `web/dist` na GitHub Pages. Jednorázově je
potřeba:

1. v nastavení repozitáře **Settings → Pages → Source** zvolit *GitHub Actions*,
2. v DNS vytvořit záznam `viewer.amsky.astrometers.eu CNAME roman-dvorak.github.io`,
3. v **Settings → Pages** vyplnit vlastní doménu a zapnout *Enforce HTTPS*
   (HTTPS je pro Web Serial nutné).

Verze, commit a čas buildu (UTC) jsou vidět v patičce a na úvodní stránce;
`vite.config.ts` je bere z `package.json`, `GITHUB_SHA` (v CI) nebo `git`.
Lokální build s necommitnutými změnami ve `web/` má za commitem `+`.

Doménu drží soubor `public/CNAME`. Build používá relativní cesty, takže funguje
v kořeni domény i v podadresáři.

## Struktura

```
src/lib/protocol.ts        parser sériového protokolu ($light, $cloud, $thrmap…)
src/lib/serial.ts          Web Serial: připojení, čtení po řádcích, příkazy
src/lib/session.ts         živá relace — poslední hodnoty a historie
src/lib/liveController.ts  zdroj živých dat (port / simulátor)
src/lib/hdf5.ts            čtení a zápis HDF5 (h5wasm, načítá se až při potřebě)
src/lib/archive.ts         výpis adresáře (i velikosti souborů), stahování s průběhem
src/lib/timeline.ts        časová osa hodin, posun výběru, dny s daty
src/lib/build.ts           verze, commit a čas buildu
src/lib/sources.ts         zadané zdroje archivu (poslední, připnuté)
src/lib/sky.ts             skládání map senzorů, palety, rozsah škály
src/lib/allsky.ts          all-sky projekce obou MLX90642 (stejný model jako sw/amsky_allsky.py)
src/components/            pohledy Live / Archive / Files, grafy, mapa oblohy
```
