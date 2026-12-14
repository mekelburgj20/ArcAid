/**
 * Countries and states a player may put on their Standings profile (B32.5,
 * ADR 0044 decision 6). MIRRORED: `src/utils/places.ts` and
 * `admin-ui/src/lib/places.ts` are the same file byte for byte, held together by
 * `src/__tests__/board-groups-parity.test.ts`. Change both.
 *
 * Countries: the 249 codes of ISO 3166-1, every one of them and no other, named by
 * Unicode CLDR 47 in English (`Intl.DisplayNames`, written down here so a Node or a
 * browser upgrade renames nothing).
 *
 * States, provinces and regions: ISO 3166-2 codes, for 23 countries only (455 of
 * them), written by hand and compared code by code with the ISO 3166-2 tables on
 * Wikipedia, 2026-12-13. Each of these countries is complete at ONE level:
 * - the level is the one people there name (UK nations, Irish counties, French and
 *   Italian regions; Belgium's ten provinces and Brussels);
 * - a place that also has a country code of its own (Puerto Rico, Guam, Aruba,
 *   Åland, Guadeloupe) is in the country list, not here.
 * Every other country has NO states here rather than a list nobody checked. Norway
 * is left out on purpose: its counties changed in 2024 and the table compared
 * against still had the old ones. To add a country, add all of one level.
 */

export const COUNTRIES: Readonly<Record<string, string>> = {
    AD: 'Andorra', AE: 'United Arab Emirates', AF: 'Afghanistan', AG: 'Antigua & Barbuda', AI: 'Anguilla',
    AL: 'Albania', AM: 'Armenia', AO: 'Angola', AQ: 'Antarctica', AR: 'Argentina', AS: 'American Samoa',
    AT: 'Austria', AU: 'Australia', AW: 'Aruba', AX: 'Åland Islands', AZ: 'Azerbaijan', BA: 'Bosnia & Herzegovina',
    BB: 'Barbados', BD: 'Bangladesh', BE: 'Belgium', BF: 'Burkina Faso', BG: 'Bulgaria', BH: 'Bahrain',
    BI: 'Burundi', BJ: 'Benin', BL: 'St. Barthélemy', BM: 'Bermuda', BN: 'Brunei', BO: 'Bolivia',
    BQ: 'Caribbean Netherlands', BR: 'Brazil', BS: 'Bahamas', BT: 'Bhutan', BV: 'Bouvet Island', BW: 'Botswana',
    BY: 'Belarus', BZ: 'Belize', CA: 'Canada', CC: 'Cocos (Keeling) Islands', CD: 'Congo - Kinshasa',
    CF: 'Central African Republic', CG: 'Congo - Brazzaville', CH: 'Switzerland', CI: 'Côte d’Ivoire',
    CK: 'Cook Islands', CL: 'Chile', CM: 'Cameroon', CN: 'China', CO: 'Colombia', CR: 'Costa Rica', CU: 'Cuba',
    CV: 'Cape Verde', CW: 'Curaçao', CX: 'Christmas Island', CY: 'Cyprus', CZ: 'Czechia', DE: 'Germany',
    DJ: 'Djibouti', DK: 'Denmark', DM: 'Dominica', DO: 'Dominican Republic', DZ: 'Algeria', EC: 'Ecuador',
    EE: 'Estonia', EG: 'Egypt', EH: 'Western Sahara', ER: 'Eritrea', ES: 'Spain', ET: 'Ethiopia', FI: 'Finland',
    FJ: 'Fiji', FK: 'Falkland Islands', FM: 'Micronesia', FO: 'Faroe Islands', FR: 'France', GA: 'Gabon',
    GB: 'United Kingdom', GD: 'Grenada', GE: 'Georgia', GF: 'French Guiana', GG: 'Guernsey', GH: 'Ghana',
    GI: 'Gibraltar', GL: 'Greenland', GM: 'Gambia', GN: 'Guinea', GP: 'Guadeloupe', GQ: 'Equatorial Guinea',
    GR: 'Greece', GS: 'South Georgia & South Sandwich Islands', GT: 'Guatemala', GU: 'Guam', GW: 'Guinea-Bissau',
    GY: 'Guyana', HK: 'Hong Kong SAR China', HM: 'Heard & McDonald Islands', HN: 'Honduras', HR: 'Croatia',
    HT: 'Haiti', HU: 'Hungary', ID: 'Indonesia', IE: 'Ireland', IL: 'Israel', IM: 'Isle of Man', IN: 'India',
    IO: 'British Indian Ocean Territory', IQ: 'Iraq', IR: 'Iran', IS: 'Iceland', IT: 'Italy', JE: 'Jersey',
    JM: 'Jamaica', JO: 'Jordan', JP: 'Japan', KE: 'Kenya', KG: 'Kyrgyzstan', KH: 'Cambodia', KI: 'Kiribati',
    KM: 'Comoros', KN: 'St. Kitts & Nevis', KP: 'North Korea', KR: 'South Korea', KW: 'Kuwait', KY: 'Cayman Islands',
    KZ: 'Kazakhstan', LA: 'Laos', LB: 'Lebanon', LC: 'St. Lucia', LI: 'Liechtenstein', LK: 'Sri Lanka',
    LR: 'Liberia', LS: 'Lesotho', LT: 'Lithuania', LU: 'Luxembourg', LV: 'Latvia', LY: 'Libya', MA: 'Morocco',
    MC: 'Monaco', MD: 'Moldova', ME: 'Montenegro', MF: 'St. Martin', MG: 'Madagascar', MH: 'Marshall Islands',
    MK: 'North Macedonia', ML: 'Mali', MM: 'Myanmar (Burma)', MN: 'Mongolia', MO: 'Macao SAR China',
    MP: 'Northern Mariana Islands', MQ: 'Martinique', MR: 'Mauritania', MS: 'Montserrat', MT: 'Malta',
    MU: 'Mauritius', MV: 'Maldives', MW: 'Malawi', MX: 'Mexico', MY: 'Malaysia', MZ: 'Mozambique', NA: 'Namibia',
    NC: 'New Caledonia', NE: 'Niger', NF: 'Norfolk Island', NG: 'Nigeria', NI: 'Nicaragua', NL: 'Netherlands',
    NO: 'Norway', NP: 'Nepal', NR: 'Nauru', NU: 'Niue', NZ: 'New Zealand', OM: 'Oman', PA: 'Panama', PE: 'Peru',
    PF: 'French Polynesia', PG: 'Papua New Guinea', PH: 'Philippines', PK: 'Pakistan', PL: 'Poland',
    PM: 'St. Pierre & Miquelon', PN: 'Pitcairn Islands', PR: 'Puerto Rico', PS: 'Palestinian Territories',
    PT: 'Portugal', PW: 'Palau', PY: 'Paraguay', QA: 'Qatar', RE: 'Réunion', RO: 'Romania', RS: 'Serbia',
    RU: 'Russia', RW: 'Rwanda', SA: 'Saudi Arabia', SB: 'Solomon Islands', SC: 'Seychelles', SD: 'Sudan',
    SE: 'Sweden', SG: 'Singapore', SH: 'St. Helena', SI: 'Slovenia', SJ: 'Svalbard & Jan Mayen', SK: 'Slovakia',
    SL: 'Sierra Leone', SM: 'San Marino', SN: 'Senegal', SO: 'Somalia', SR: 'Suriname', SS: 'South Sudan',
    ST: 'São Tomé & Príncipe', SV: 'El Salvador', SX: 'Sint Maarten', SY: 'Syria', SZ: 'Eswatini',
    TC: 'Turks & Caicos Islands', TD: 'Chad', TF: 'French Southern Territories', TG: 'Togo', TH: 'Thailand',
    TJ: 'Tajikistan', TK: 'Tokelau', TL: 'Timor-Leste', TM: 'Turkmenistan', TN: 'Tunisia', TO: 'Tonga',
    TR: 'Türkiye', TT: 'Trinidad & Tobago', TV: 'Tuvalu', TW: 'Taiwan', TZ: 'Tanzania', UA: 'Ukraine', UG: 'Uganda',
    UM: 'U.S. Outlying Islands', US: 'United States', UY: 'Uruguay', UZ: 'Uzbekistan', VA: 'Vatican City',
    VC: 'St. Vincent & Grenadines', VE: 'Venezuela', VG: 'British Virgin Islands', VI: 'U.S. Virgin Islands',
    VN: 'Vietnam', VU: 'Vanuatu', WF: 'Wallis & Futuna', WS: 'Samoa', YE: 'Yemen', YT: 'Mayotte', ZA: 'South Africa',
    ZM: 'Zambia', ZW: 'Zimbabwe',
};

/** Country code -> the part of the ISO 3166-2 code after the dash -> name. */
export const SUBDIVISIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    US: {
        AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
        CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii',
        ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana',
        ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi',
        MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey',
        NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma',
        OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota',
        TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington',
        WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
    },
    CA: {
        AB: 'Alberta', BC: 'British Columbia', MB: 'Manitoba', NB: 'New Brunswick', NL: 'Newfoundland and Labrador',
        NT: 'Northwest Territories', NS: 'Nova Scotia', NU: 'Nunavut', ON: 'Ontario', PE: 'Prince Edward Island',
        QC: 'Quebec', SK: 'Saskatchewan', YT: 'Yukon',
    },
    MX: {
        AGU: 'Aguascalientes', BCN: 'Baja California', BCS: 'Baja California Sur', CAM: 'Campeche', CHP: 'Chiapas',
        CHH: 'Chihuahua', COA: 'Coahuila', COL: 'Colima', DUR: 'Durango', GUA: 'Guanajuato', GRO: 'Guerrero',
        HID: 'Hidalgo', JAL: 'Jalisco', CMX: 'Mexico City', MIC: 'Michoacán', MOR: 'Morelos', NAY: 'Nayarit',
        NLE: 'Nuevo León', OAX: 'Oaxaca', PUE: 'Puebla', QUE: 'Querétaro', ROO: 'Quintana Roo',
        SLP: 'San Luis Potosí', SIN: 'Sinaloa', SON: 'Sonora', MEX: 'State of Mexico', TAB: 'Tabasco',
        TAM: 'Tamaulipas', TLA: 'Tlaxcala', VER: 'Veracruz', YUC: 'Yucatán', ZAC: 'Zacatecas',
    },
    BR: {
        AC: 'Acre', AL: 'Alagoas', AP: 'Amapá', AM: 'Amazonas', BA: 'Bahia', CE: 'Ceará', DF: 'Distrito Federal',
        ES: 'Espírito Santo', GO: 'Goiás', MA: 'Maranhão', MT: 'Mato Grosso', MS: 'Mato Grosso do Sul',
        MG: 'Minas Gerais', PA: 'Pará', PB: 'Paraíba', PR: 'Paraná', PE: 'Pernambuco', PI: 'Piauí',
        RJ: 'Rio de Janeiro', RN: 'Rio Grande do Norte', RS: 'Rio Grande do Sul', RO: 'Rondônia', RR: 'Roraima',
        SC: 'Santa Catarina', SP: 'São Paulo', SE: 'Sergipe', TO: 'Tocantins',
    },
    AR: {
        B: 'Buenos Aires', C: 'Buenos Aires (city)', K: 'Catamarca', H: 'Chaco', U: 'Chubut', X: 'Córdoba',
        W: 'Corrientes', E: 'Entre Ríos', P: 'Formosa', Y: 'Jujuy', L: 'La Pampa', F: 'La Rioja', M: 'Mendoza',
        N: 'Misiones', Q: 'Neuquén', R: 'Río Negro', A: 'Salta', J: 'San Juan', D: 'San Luis', Z: 'Santa Cruz',
        S: 'Santa Fe', G: 'Santiago del Estero', V: 'Tierra del Fuego', T: 'Tucumán',
    },
    GB: {
        ENG: 'England', NIR: 'Northern Ireland', SCT: 'Scotland', WLS: 'Wales',
    },
    IE: {
        CW: 'Carlow', CN: 'Cavan', CE: 'Clare', CO: 'Cork', DL: 'Donegal', D: 'Dublin', G: 'Galway', KY: 'Kerry',
        KE: 'Kildare', KK: 'Kilkenny', LS: 'Laois', LM: 'Leitrim', LK: 'Limerick', LD: 'Longford', LH: 'Louth',
        MO: 'Mayo', MH: 'Meath', MN: 'Monaghan', OY: 'Offaly', RN: 'Roscommon', SO: 'Sligo', TA: 'Tipperary',
        WD: 'Waterford', WH: 'Westmeath', WX: 'Wexford', WW: 'Wicklow',
    },
    DE: {
        BW: 'Baden-Württemberg', BY: 'Bavaria', BE: 'Berlin', BB: 'Brandenburg', HB: 'Bremen', HH: 'Hamburg',
        HE: 'Hesse', NI: 'Lower Saxony', MV: 'Mecklenburg-Western Pomerania', NW: 'North Rhine-Westphalia',
        RP: 'Rhineland-Palatinate', SL: 'Saarland', SN: 'Saxony', ST: 'Saxony-Anhalt', SH: 'Schleswig-Holstein',
        TH: 'Thuringia',
    },
    AT: {
        '1': 'Burgenland', '2': 'Carinthia', '3': 'Lower Austria', '5': 'Salzburg', '6': 'Styria', '7': 'Tyrol',
        '4': 'Upper Austria', '9': 'Vienna', '8': 'Vorarlberg',
    },
    CH: {
        AG: 'Aargau', AR: 'Appenzell Ausserrhoden', AI: 'Appenzell Innerrhoden', BL: 'Basel-Landschaft',
        BS: 'Basel-Stadt', BE: 'Bern', FR: 'Fribourg', GE: 'Geneva', GL: 'Glarus', GR: 'Graubünden', JU: 'Jura',
        LU: 'Lucerne', NE: 'Neuchâtel', NW: 'Nidwalden', OW: 'Obwalden', SH: 'Schaffhausen', SZ: 'Schwyz',
        SO: 'Solothurn', SG: 'St. Gallen', TG: 'Thurgau', TI: 'Ticino', UR: 'Uri', VS: 'Valais', VD: 'Vaud',
        ZG: 'Zug', ZH: 'Zurich',
    },
    FR: {
        ARA: 'Auvergne-Rhône-Alpes', BFC: 'Bourgogne-Franche-Comté', BRE: 'Brittany', CVL: 'Centre-Val de Loire',
        '20R': 'Corsica', GES: 'Grand Est', HDF: 'Hauts-de-France', IDF: 'Île-de-France', NOR: 'Normandy',
        NAQ: 'Nouvelle-Aquitaine', OCC: 'Occitanie', PDL: 'Pays de la Loire', PAC: 'Provence-Alpes-Côte d’Azur',
    },
    BE: {
        VAN: 'Antwerp', BRU: 'Brussels', VOV: 'East Flanders', VBR: 'Flemish Brabant', WHT: 'Hainaut', WLG: 'Liège',
        VLI: 'Limburg', WLX: 'Luxembourg', WNA: 'Namur', WBR: 'Walloon Brabant', VWV: 'West Flanders',
    },
    NL: {
        DR: 'Drenthe', FL: 'Flevoland', FR: 'Friesland', GE: 'Gelderland', GR: 'Groningen', LI: 'Limburg',
        NB: 'North Brabant', NH: 'North Holland', OV: 'Overijssel', ZH: 'South Holland', UT: 'Utrecht',
        ZE: 'Zeeland',
    },
    IT: {
        '65': 'Abruzzo', '75': 'Apulia', '77': 'Basilicata', '78': 'Calabria', '72': 'Campania',
        '45': 'Emilia-Romagna', '36': 'Friuli Venezia Giulia', '62': 'Lazio', '42': 'Liguria', '25': 'Lombardy',
        '57': 'Marche', '67': 'Molise', '21': 'Piedmont', '88': 'Sardinia', '82': 'Sicily',
        '32': 'Trentino-Alto Adige', '52': 'Tuscany', '55': 'Umbria', '23': 'Valle d’Aosta', '34': 'Veneto',
    },
    ES: {
        AN: 'Andalusia', AR: 'Aragon', AS: 'Asturias', IB: 'Balearic Islands', PV: 'Basque Country',
        CN: 'Canary Islands', CB: 'Cantabria', CL: 'Castile and León', CM: 'Castilla-La Mancha', CT: 'Catalonia',
        CE: 'Ceuta', EX: 'Extremadura', GA: 'Galicia', RI: 'La Rioja', MD: 'Madrid', ML: 'Melilla', MC: 'Murcia',
        NC: 'Navarre', VC: 'Valencian Community',
    },
    PT: {
        '01': 'Aveiro', '20': 'Azores', '02': 'Beja', '03': 'Braga', '04': 'Bragança', '05': 'Castelo Branco',
        '06': 'Coimbra', '07': 'Évora', '08': 'Faro', '09': 'Guarda', '10': 'Leiria', '11': 'Lisbon',
        '30': 'Madeira', '12': 'Portalegre', '13': 'Porto', '14': 'Santarém', '15': 'Setúbal',
        '16': 'Viana do Castelo', '17': 'Vila Real', '18': 'Viseu',
    },
    DK: {
        '84': 'Capital Region', '82': 'Central Denmark', '81': 'North Denmark', '83': 'Southern Denmark',
        '85': 'Zealand',
    },
    SE: {
        K: 'Blekinge', W: 'Dalarna', I: 'Gotland', X: 'Gävleborg', N: 'Halland', Z: 'Jämtland', F: 'Jönköping',
        H: 'Kalmar', G: 'Kronoberg', BD: 'Norrbotten', M: 'Skåne', AB: 'Stockholm', D: 'Södermanland', C: 'Uppsala',
        S: 'Värmland', AC: 'Västerbotten', Y: 'Västernorrland', U: 'Västmanland', O: 'Västra Götaland', T: 'Örebro',
        E: 'Östergötland',
    },
    FI: {
        '08': 'Central Finland', '07': 'Central Ostrobothnia', '05': 'Kainuu', '06': 'Kanta-Häme',
        '09': 'Kymenlaakso', '10': 'Lapland', '13': 'North Karelia', '14': 'North Ostrobothnia', '15': 'North Savo',
        '12': 'Ostrobothnia', '11': 'Pirkanmaa', '16': 'Päijät-Häme', '17': 'Satakunta', '02': 'South Karelia',
        '03': 'South Ostrobothnia', '04': 'South Savo', '19': 'Southwest Finland', '18': 'Uusimaa',
    },
    PL: {
        '30': 'Greater Poland', '26': 'Holy Cross', '04': 'Kuyavia-Pomerania', '12': 'Lesser Poland', '10': 'Łódź',
        '02': 'Lower Silesia', '06': 'Lublin', '08': 'Lubusz', '14': 'Mazovia', '16': 'Opole', '20': 'Podlaskie',
        '22': 'Pomerania', '24': 'Silesia', '18': 'Subcarpathia', '28': 'Warmia-Masuria', '32': 'West Pomerania',
    },
    AU: {
        ACT: 'Australian Capital Territory', NSW: 'New South Wales', NT: 'Northern Territory', QLD: 'Queensland',
        SA: 'South Australia', TAS: 'Tasmania', VIC: 'Victoria', WA: 'Western Australia',
    },
    NZ: {
        AUK: 'Auckland', BOP: 'Bay of Plenty', CAN: 'Canterbury', CIT: 'Chatham Islands', GIS: 'Gisborne',
        HKB: 'Hawke’s Bay', MWT: 'Manawatū-Whanganui', MBH: 'Marlborough', NSN: 'Nelson', NTL: 'Northland',
        OTA: 'Otago', STL: 'Southland', TKI: 'Taranaki', TAS: 'Tasman', WKO: 'Waikato', WGN: 'Wellington',
        WTC: 'West Coast',
    },
    JP: {
        '23': 'Aichi', '05': 'Akita', '02': 'Aomori', '12': 'Chiba', '38': 'Ehime', '18': 'Fukui', '40': 'Fukuoka',
        '07': 'Fukushima', '21': 'Gifu', '10': 'Gunma', '34': 'Hiroshima', '01': 'Hokkaido', '28': 'Hyogo',
        '08': 'Ibaraki', '17': 'Ishikawa', '03': 'Iwate', '37': 'Kagawa', '46': 'Kagoshima', '14': 'Kanagawa',
        '39': 'Kochi', '43': 'Kumamoto', '26': 'Kyoto', '24': 'Mie', '04': 'Miyagi', '45': 'Miyazaki',
        '20': 'Nagano', '42': 'Nagasaki', '29': 'Nara', '15': 'Niigata', '44': 'Oita', '33': 'Okayama',
        '47': 'Okinawa', '27': 'Osaka', '41': 'Saga', '11': 'Saitama', '25': 'Shiga', '32': 'Shimane',
        '22': 'Shizuoka', '36': 'Tokushima', '13': 'Tokyo', '09': 'Tochigi', '31': 'Tottori', '16': 'Toyama',
        '30': 'Wakayama', '06': 'Yamagata', '35': 'Yamaguchi', '19': 'Yamanashi',
    },
};
