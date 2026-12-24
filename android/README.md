# Scriptorium na Androida

Scriptorium to offline'owy czytnik PDF dla tabletów. Aplikacja domyślnie blokuje obrót do orientacji pionowej i uruchamia lokalnie spakowaną wersję czytnika wewnątrz WebView.

## Funkcje

- **Półka i książka 3D** — biblioteka książek, realistyczna oprawa i półki oraz przewracanie kartek gestem. W tym widoku przewracanie działa tylko po dotknięciu książki.
- **Widok samych stron** — rozkładówka dwóch stron bez obudowy ani pokoju, z widoczną animacją przewracania kartki. Strony można przewracać gestem, przyciskami lub stukając przy krawędzi. Widok obsługuje powiększanie gestem szczypania i przesuwanie powiększonej strony.
- **Czytanie i nawigacja** — pasek miniaturek/nawigacji, skok do numeru strony, zakładka, wyszukiwanie tekstu i lupa do czytania.
- **Notatki** — pióro, ołówek, dwa zakreślacze, krótkie notatki przypięte do zaznaczeń, gumka oraz cofanie i ponawianie zmian.
- **Ustawienia biblioteki i książek** — grupowanie i sortowanie książek oraz wybór wyglądu papieru z gotowych typów.
- **Pliki lokalne** — wybór wielu PDF-ów z Androidowego selektora dokumentów albo wybór folderu. PDF-y w folderach są skanowane rekurencyjnie i trafiają na półkę nazwaną od folderu głównego.
- **Eksport** — zapisywanie PDF-ów i kopii ZIP przez systemowe okno wyboru miejsca.

PDF-y są renderowane lokalnie przez dołączony PDF.js. Po otwarciu pliku WebView pobiera jego zawartość przez krótkotrwały, jednorazowy adres obsługiwany przez Androida; plik nie jest wysyłany do sieci ani kodowany w całości w JavaScripcie.

W rozkładówce poziomy swipe palcem przewraca stronę nawet przy wybranym narzędziu. Krótsze poziome ruchy zapisują kreskę po podniesieniu palca; ruchy, które nie są poziomym swipe'em, rysują od razu. Przytrzymanie przed ruchem pozwala rysować poziome kreski palcem. Drugi palec rozpoczyna powiększanie także wtedy, gdy aktywne jest narzędzie rysowania. Aktualizacja tuszu jest grupowana do klatek ekranu, a ukryty renderer książki 3D pozostaje zatrzymany w tym trybie.

## Budowanie i instalacja

Wymagany jest JDK 17+ oraz Android SDK z platformą API 37. Wrapper Gradle korzysta z Gradle 9.6.0.

Z katalogu `android/` uruchom:

```bash
./gradlew --no-daemon assembleDebug
```

APK powstaje w `app/build/outputs/apk/debug/app-debug.apk`. Instalacja na podłączonym urządzeniu:

```bash
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

## Struktura

- `app/src/main/java/org/scriptorium/folioreader/MainActivity.kt` — WebView, blokada ruchu sieciowego i integracja z Android Storage Access Framework.
- `app/src/main/java/org/scriptorium/folioreader/OneShotLocalPdfPathHandler.kt` — strumieniowe udostępnianie wybranego PDF-a w WebView.
- `app/src/main/assets/folio/` — interfejs czytnika, PDF.js, Three.js, czcionki i pozostałe zasoby działające offline.
- `app/src/main/assets/folio/js/flat-reader.js` — dodatkowy widok rozkładówki.

## Mostek Androida

`window.FolioAndroid` udostępnia stronie metody natywne:

- `getPlatformInfo()` — informacje o platformie i obsługiwanych funkcjach.
- `pickPdfFiles()` — otwiera wielokrotny wybór PDF-ów; wynik trafia w zdarzeniu `folioandroid:pdfs`.
- `pickFolder()` — otwiera wybór folderu; wynik trafia w `folioandroid:folder`.
- `listFolderPdfFiles(treeUri)` — zwraca metadane PDF-ów z wybranego folderu i podfolderów.
- `getLocalPdfUrl(uri)` — wydaje jednorazowy adres do odczytu lokalnego PDF-a.
- `savePdf(base64, name)` i `saveFile(base64, name, mimeType)` — zapisują PDF albo ZIP przez systemowe okno zapisu; rezultat trafia w `folioandroid:export`.

Selektor HTML `<input type="file">` również jest obsługiwany, więc otwieranie PDF-ów z interfejsu Folio korzysta ze standardowego przycisku „PDFs”. Aplikacja nie deklaruje uprawnienia `INTERNET` ani szerokiego dostępu do plików. Zasoby interfejsu są wbudowane w APK.

## Pochodzenie interfejsu

Interfejs i jego zasoby bazują na repozytorium wskazanym w zleceniu: <https://github.com/proclus381/folio>. Zmiany Androidowe i drugi tryb czytania znajdują się w tym projekcie. Dołączone biblioteki i czcionki zawierają własne pliki licencyjne w katalogach `vendor/` i `fonts/`. Sprawdzona kopia repozytorium Folio nie zawiera pliku licencji w katalogu głównym; przed publikacją aplikacji trzeba osobno ustalić warunki redystrybucji kodu i zasobów Folio.
