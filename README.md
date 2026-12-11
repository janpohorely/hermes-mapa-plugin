# Mapa firmy – stránka v aplikaci Hermes

Plugin pro desktopovou aplikaci Hermes. Přidá do levého menu položku **Mapa firmy**: kokpit celé firmy
s přibližováním, stavem věcí a konverzacemi s Hermesem u každé části.

- Konverzace se čte a vede přímo v mapě, v jejím bočním bloku (ten jde roztáhnout). Je to táž živá
  konverzace jako v běžném chatu, ne kopie: co se napíše na jednom místě, je i na druhém.
- Data i stránku bere ze serveru Hermese (plugin `company-map`, `/api/plugins/company-map/*`),
  konverzace přes bránu Hermese (stejnou cestou jako běžný chat aplikace).
- Zdroj a popis: `/home/hermes/mapa-firmy` na serveru Hermese (`app/plugin.js` je hlavní kopie).
- Úkol v Odoo: https://odoo.cockyna.cz/odoo/project.task/77
