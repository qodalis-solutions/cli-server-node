/**
 * The block pack of the weather plugin: the block `weather:forecast` for the site plugin (`site.blocks`), the example of a block that a plugin adds. The template is a
 * container with the city and the units as data attributes; the script (the plugin's own code, trusted, no sandbox unless the page has an uploaded theme's script) reads
 * the public route and fills the block with text; nothing it receives is ever put in as HTML.
 */
import { WEATHER_PUBLIC_PREFIX } from './weather-public';

const SCRIPT = `(function () {
    'use strict';
    var ROUTE = '${WEATHER_PUBLIC_PREFIX}/forecast';
    function text(tag, className, value) {
        var el = document.createElement(tag);
        el.className = className;
        el.textContent = value;
        return el;
    }
    function fill(box) {
        var status = box.querySelector('.weather-forecast__status');
        var units = box.getAttribute('data-units') === 'imperial' ? 'imperial' : 'metric';
        var unit = units === 'imperial' ? '\\u00b0F' : '\\u00b0C';
        var url = ROUTE + '?city=' + encodeURIComponent(box.getAttribute('data-city') || '') + '&units=' + units;
        fetch(url, { credentials: 'omit' })
            .then(function (res) { if (!res.ok) throw new Error('status ' + res.status); return res.json(); })
            .then(function (data) {
                var list = document.createElement('ul');
                list.className = 'weather-forecast__days';
                (data.days || []).forEach(function (day) {
                    var item = document.createElement('li');
                    item.className = 'weather-forecast__day';
                    item.appendChild(text('span', 'weather-forecast__date', String(day.date)));
                    item.appendChild(text('span', 'weather-forecast__condition', day.condition == null ? '' : String(day.condition)));
                    item.appendChild(text('span', 'weather-forecast__temps', (day.min == null ? '?' : day.min) + ' / ' + (day.max == null ? '?' : day.max) + unit));
                    if (day.rain != null) item.appendChild(text('span', 'weather-forecast__rain', day.rain + '%'));
                    list.appendChild(item);
                });
                var heading = text('p', 'weather-forecast__place', String(data.location || ''));
                box.textContent = '';
                box.appendChild(heading);
                box.appendChild(list);
            })
            .catch(function () { if (status) status.textContent = 'The forecast is not available now.'; });
    }
    var boxes = document.querySelectorAll('.weather-forecast');
    for (var i = 0; i < boxes.length; i++) fill(boxes[i]);
})();
`;

/** The shape `site.blocks.register` takes (the site engine's `BlockPack`; written out here so the plugin needs no dependency on the site plugin). */
export interface WeatherBlockPack {
    id: string;
    name: string;
    blocks: Array<{ type: string; name: string; category: string; description?: string; template: string; fields: Array<Record<string, unknown> & { name: string; label: string; type: string }> }>;
    css: string[];
    js: string[];
    files: Array<{ path: string; content: string }>;
    publicRoutes: string[];
}

/** The pack as `site.blocks.register` takes it. */
export function weatherBlockPack(): WeatherBlockPack {
    return {
        id: 'weather',
        name: 'Weather',
        blocks: [
            {
                type: 'weather:forecast',
                name: 'Weather forecast',
                category: 'content',
                description: 'The forecast of the next days for a city (the weather plugin)',
                template: 'blocks/forecast.html',
                fields: [
                    { name: 'city', label: 'City', type: 'string', maxLength: 100, default: 'London' },
                    { name: 'units', label: 'Units', type: 'select', options: [{ value: 'metric', label: 'Metric (\u00b0C)' }, { value: 'imperial', label: 'Imperial (\u00b0F)' }], default: 'metric' },
                ],
            },
        ],
        css: ['css/weather.css'],
        js: ['js/weather.js'],
        files: [
            { path: 'blocks/forecast.html', content: '<div class="weather-forecast" data-city="{{city}}" data-units="{{units}}"><p class="weather-forecast__status">Loading the forecast\u2026</p></div>' },
            {
                path: 'css/weather.css',
                content: '.weather-forecast{padding:1rem;border:1px solid rgba(127,127,127,.35);border-radius:.5rem}.weather-forecast__place{font-weight:600;margin:0 0 .5rem}.weather-forecast__days{list-style:none;margin:0;padding:0;display:grid;gap:.25rem}.weather-forecast__day{display:flex;gap:1rem;justify-content:space-between}.weather-forecast__status{margin:0;opacity:.7}',
            },
            { path: 'js/weather.js', content: SCRIPT },
        ],
        publicRoutes: [`${WEATHER_PUBLIC_PREFIX}/`],
    };
}
