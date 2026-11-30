import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Circle,
  CircleMarker,
  GeoJSON,
  MapContainer,
  Marker,
  Polyline,
  Popup,
  TileLayer,
  useMap,
  ZoomControl,
} from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import stationData from '../data/mrt_lrt_stations.json';
import { ParkingSpot } from '../types';
import type { PublicParkingLot } from '@/features/publicParking/types';
import { DEFAULT_PUBLIC_PARKING_PHOTO, getPublicLotPhotoUrl } from '@/features/publicParking/types';
import { loadRailNetworkData } from '@/services/transitData';
import { watchDeviceLocation } from '@/services/deviceCapabilities';
import { showAlert } from '@/components/common/ModalProvider';
import { useTheme } from '@/app/theme/ThemeContext';
import SystemSelect from '@/components/ui/SystemSelect';
import StationPickerSheet from './StationPickerSheet';
import { resolveSpotCoordinates } from '../lib/geofence';
import { resolveCanonicalStation } from '@/services/pedestrianWalkingService';
import {
  Search,
  Navigation,
  Train,
  ChevronDown,
  Layers,
  Loader2,
  LocateFixed,
  Info,
  Bus,
  Footprints,
  Car,
  ExternalLink,
  MapPin,
  X,
} from 'lucide-react';
import {
  RealtimeGeoJsonCollection,
  getRealtimeVehiclesGeoJson,
} from '@/services/gtfsRealtimeApi';
import {
  getAllRapidBusRoutes,
  getRapidBusRoute,
  normalizeBusRouteCode,
  findConnectingBusRoutes,
  findRoutesServingStation,
  distanceMetersBetween,
  RapidBusRoute,
} from '@/services/rapidBusService';
import {
  planMultimodalJourney,
  MultimodalPlanResult,
  CommuterPreference,
} from '@/services/multimodalRoutingService';
import {
  calculateDrivingRoute,
  DrivingRouteResult,
} from '@/services/drivingRouteService';



// ---- GTFS GeoJSON types ----
interface RailLineFeature {
  type: 'Feature';
  properties: { route_id: string; route_name: string; route_color: string };
  geometry: { type: 'LineString'; coordinates: [number, number][] };
}
interface GeoJsonCollection<T> {
  type: 'FeatureCollection';
  features: T[];
}

// ---- Distance calculation helper (Haversine formula in km) ----
const distanceBetweenKm = (
  origin: { lat: number; lng: number },
  destination: { lat: number; lng: number },
) => {
  const earthRadiusKm = 6371;
  const toRadians = (degrees: number) => degrees * (Math.PI / 180);
  const latitudeDelta = toRadians(destination.lat - origin.lat);
  const longitudeDelta = toRadians(destination.lng - origin.lng);
  const originLatitude = toRadians(origin.lat);
  const destinationLatitude = toRadians(destination.lat);
  const haversine =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(originLatitude) * Math.cos(destinationLatitude) * Math.sin(longitudeDelta / 2) ** 2;

  return earthRadiusKm * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
};

// ---- Official Line Colors & Design Specification ----
export const TRANSIT_LINE_COLORS: Record<string, { name: string; color: string; code: string }> = {
  KJ: { name: 'Kelana Jaya', color: '#D9248A', code: 'KJ' },
  AG: { name: 'Ampang', color: '#F59E0B', code: 'AG' },
  SP: { name: 'Sri Petaling', color: '#8E2A4E', code: 'SP' },
  KG: { name: 'Kajang Line', color: '#059669', code: 'KG' },
  PY: { name: 'Putrajaya Line', color: '#FFCD00', code: 'PY' },
  MR: { name: 'KL Monorail', color: '#84BD00', code: 'MR' },
  SA: { name: 'Shah Alam Line', color: '#FF00FF', code: 'SA' },
  KT: { name: 'KLIA Transit / Ekspres', color: '#7B1FA2', code: 'KT' },
  BRT: { name: 'BRT Sunway', color: '#115740', code: 'BRT' },
};

export function cleanStationName(rawName: string): string {
  if (!rawName) return '';
  return rawName
    .replace(/^(?:(?:(?:AG|SP|KJ|KG|PY|MR|SA|KT|KB|KC|KA|KD)\d{1,3}[A-Z]?|ERL|BRT)\s*[\/-]?\s*)+/i, '')
    .replace(/\s+(?:LRT|MRT|Station|Komuter Station)$/i, '')
    .replace(/\s*\((?:LRT|MRT|Monorail|Komuter)\)$/i, '')
    .trim() || rawName;
}

export function getStationCode(feature: any): string {
  const p = feature?.properties || {};
  if (p.ref && typeof p.ref === 'string') {
    const m = p.ref.match(/\b(KJ|AG|SP|KG|PY|MR|SA)\d+\b/i);
    if (m) return m[0].toUpperCase();
    return p.ref.split(';')[0].trim().toUpperCase();
  }
  const name = String(p.name || '');
  const m = name.match(/\b(KJ|AG|SP|KG|PY|MR|SA)\d+\b/i);
  if (m) return m[0].toUpperCase();
  return '';
}

export function getStationLines(feature: any): string[] {
  const p = feature.properties || {};
  const name = String(p.name || '');
  const ref = String(p.ref || '');
  const network = String(p.network || '');
  const combined = (name + ' ' + ref + ' ' + network);

  const matched: string[] = [];
  const matches: string[] = Array.from(combined.match(/\b(KJ|AG|SP|KG|PY|MR|SA)\d*\b/g) ?? []);
  matches.forEach((m: string) => {
    const code = m.slice(0, 2);
    if (TRANSIT_LINE_COLORS[code] && !matched.includes(code)) {
      matched.push(code);
    }
  });

  if (/kelana jaya/i.test(combined) && !matched.includes('KJ')) matched.push('KJ');
  if (/ampang/i.test(combined) && !matched.includes('AG')) matched.push('AG');
  if (/sri petaling/i.test(combined) && !matched.includes('SP')) matched.push('SP');
  if (/(kajang|sbk)/i.test(combined) && !matched.includes('KG')) matched.push('KG');
  if (/(putrajaya|ssp)/i.test(combined) && !matched.includes('PY')) matched.push('PY');
  if (/monorail/i.test(combined) && !matched.includes('MR')) matched.push('MR');
  if (/(shah alam line|lrt\s*3|lrt3|\bsal\b)/i.test(combined) && !matched.includes('SA')) matched.push('SA');

  // Key Klang Valley interchanges and shared corridors
  if (/Masjid Jamek/i.test(name)) {
    ['AG', 'SP', 'KJ'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Pasar Seni/i.test(name)) {
    ['KJ', 'KG'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/KL Sentral/i.test(name)) {
    ['KJ', 'MR', 'KG'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Titiwangsa/i.test(name)) {
    ['AG', 'SP', 'MR', 'PY'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Hang Tuah/i.test(name)) {
    ['AG', 'SP', 'MR'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Chan Sow Lin/i.test(name)) {
    ['AG', 'SP', 'PY'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Tun Razak Exchange/i.test(name)) {
    ['KG', 'PY'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Maluri/i.test(name)) {
    ['AG', 'KG'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Bukit Bintang/i.test(name)) {
    ['MR', 'KG'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Ampang Park/i.test(name)) {
    ['KJ', 'PY'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Sungai Besi/i.test(name)) {
    ['SP', 'PY'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Bandar Utama/i.test(name)) {
    ['KG', 'SA'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Kwasa Damansara/i.test(name)) {
    ['KG', 'PY'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Bandar Tasik Selatan/i.test(name)) {
    ['SP', 'KT'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Kampung Batu/i.test(name)) {
    ['PY', 'KC'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  } else if (/Putra Heights/i.test(name)) {
    ['SP', 'KJ'].forEach((c) => { if (!matched.includes(c)) matched.push(c); });
  }

  // Shared track corridor for Ampang & Sri Petaling (Sentul Timur to Chan Sow Lin)
  const sharedAgSp = ['Sentul Timur', 'Sentul', 'PWTC', 'Sultan Ismail', 'Bandaraya', 'Plaza Rakyat', 'Pudu'];
  if (sharedAgSp.some((s) => name.includes(s))) {
    if (!matched.includes('AG')) matched.push('AG');
    if (!matched.includes('SP')) matched.push('SP');
  }

  return matched.length > 0 ? matched : ['KJ'];
}

function getRingBackground(lineCodes: string[]): string {
  const colors = lineCodes.map((c) => TRANSIT_LINE_COLORS[c]?.color || '#007AFF');
  if (colors.length === 1) return colors[0];
  const step = 360 / colors.length;
  const segments = colors.map((col, i) => `${col} ${i * step}deg ${(i + 1) * step}deg`);
  return `conic-gradient(${segments.join(', ')})`;
}

// ---- Custom Marker Icons ----
const carGlyph = '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M18.92 6.01C18.72 5.42 18.16 5 17.5 5h-11c-.66 0-1.22.42-1.42 1.01L3 12v8c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1h12v1c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-8l-2.08-5.99zM6.85 7h10.29l1.04 3H5.81l1.04-3zM19 17H5v-4.66l.12-.34h13.76l.12.34V17z"/><circle cx="7.5" cy="14.5" r="1.5"/><circle cx="16.5" cy="14.5" r="1.5"/></svg>';

function bayMarker(selected: boolean) {
  return L.divIcon({
    className: selected ? 'bay-marker bay-marker--selected' : 'bay-marker',
    html: carGlyph,
    iconSize: [32, 32],
    iconAnchor: [16, 16],
  });
}

const parkingIcon = bayMarker(false);
const selectedParkingIcon = bayMarker(true);

function createPublicLotMarkerIcon(available: number, isSelected: boolean): L.DivIcon {
  const isFull = available <= 0;
  const isLow = available > 0 && available <= 5;
  const bg = isFull
    ? '#ef4444'
    : isLow
    ? '#f59e0b'
    : isSelected
    ? '#0071e3'
    : '#6366f1';

  return L.divIcon({
    className: 'custom-public-lot-marker',
    html: `
      <div style="position: relative; display: flex; flex-direction: column; align-items: center; cursor: pointer;">
        <div style="display: flex; align-items: center; gap: 4px; padding: 3px 8px; border-radius: 9999px; background: ${bg}; color: white; font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', sans-serif; box-shadow: 0 4px 14px rgba(0,0,0,0.3), 0 0 0 2px white; white-space: nowrap; font-size: 11px; font-weight: 800;">
          ${carGlyph}
          <span>${isFull ? 'FULL' : `${available} bays`}</span>
        </div>
        <div style="width: 0; height: 0; border-left: 5px solid transparent; border-right: 5px solid transparent; border-top: 5px solid ${bg}; margin-top: -1px;"></div>
      </div>
    `,
    iconSize: [84, 30],
    iconAnchor: [42, 30],
    popupAnchor: [0, -30],
  });
}

const userLocationIcon = L.divIcon({
  className: 'custom-user-location-icon',
  html: `
    <div class="user-marker-pulse-wrapper">
      <div class="user-marker-pulse"></div>
      <div class="user-marker-core"></div>
    </div>
  `,
  iconSize: [36, 36],
  iconAnchor: [18, 18],
  popupAnchor: [0, -18],
});

const stationEntranceIcon = L.divIcon({
  className: 'journey-station-marker',
  html: '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2c-4 0-8 .5-8 4v9.5C4 17.43 5.57 19 7.5 19L6 20.5v.5h12v-.5L16.5 19c1.93 0 3.5-1.57 3.5-3.5V6c0-3.5-4-4-8-4zM7.5 17c-.83 0-1.5-.67-1.5-1.5S6.67 14 7.5 14s1.5.67 1.5 1.5S8.33 17 7.5 17zm3.5-7H6V6h5v4zm2 0V6h5v4h-5zm5.5 7c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zM12 4c3.03 0 3.92.54 4 1H8c.08-.46.97-1 4-1z"/></svg>',
  iconSize: [30, 30],
  iconAnchor: [15, 15],
});

// ---- Station Marker Generator based on Station Marker System Spec ----
interface StationMarkerOptions {
  rawName: string;
  lines: string[];
  isInterchange: boolean;
  isSelected: boolean;
  isSearchOrigin: boolean;
}

function createStationMarkerIcon(opts: StationMarkerOptions): L.DivIcon {
  const { rawName, lines, isInterchange, isSelected, isSearchOrigin } = opts;
  const cleanName = cleanStationName(rawName);

  const size = 44;
  const primaryColor = TRANSIT_LINE_COLORS[lines[0]]?.color || '#007AFF';
  const background = getRingBackground(lines);

  const markerClasses = [
    'station-marker',
    'station-marker-hitbox',
    isSelected ? 'is-active is-selected' : '',
    isSearchOrigin ? 'is-search-origin' : '',
    isInterchange ? 'is-interchange' : '',
  ].filter(Boolean).join(' ');

  const labelText = isSearchOrigin ? `${cleanName} · Origin` : cleanName;

  const html = `
    <div class="${markerClasses}" style="--station-color: ${primaryColor}; width: ${size}px; height: ${size}px;">
      <div class="station-pill-label">
        <span>${labelText}</span>
      </div>
      <span class="station-marker__pulse"></span>
      <div class="station-marker__dot station-marker-disc" style="background: ${background};">
        <span class="station-marker__center"></span>
      </div>
    </div>
  `;

  return L.divIcon({
    className: 'custom-station-icon',
    html,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    popupAnchor: [0, -(size / 2) - 4],
  });
}

function createClusterIcon(count: number): L.DivIcon {
  const html = `
    <div class="station-cluster-bubble">
      ${count}
    </div>
  `;
  return L.divIcon({
    className: 'custom-station-icon',
    html,
    iconSize: [36, 36],
    iconAnchor: [18, 18],
    popupAnchor: [0, -18],
  });
}

const normalizeStationKey = (value: string) =>
  value.trim().toLowerCase().replace(/[^a-z0-9]/g, '');

const getStationKeys = (feature: any): string[] => {
  const p = feature.properties || {};
  return [
    p.name,
    p['name:en'],
    p.full_name,
    p.ref,
    cleanStationName(p.name || ''),
    cleanStationName(p['name:en'] || ''),
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map(normalizeStationKey);
};

// ---- Props ----
interface CommuterMapProps {
  spots: ParkingSpot[];
  onStationSelect: (stationName: string, lat: number, lng: number, stopId?: string) => void;
  selectedStationId?: string | null;
  selectedStation: string | null;
  selectedStationCoords: { lat: number; lng: number } | null;
  selectedSpot: ParkingSpot | null;
  onSpotClick: (spot: ParkingSpot) => void;
  distanceRadius: number;
  onDistanceRadiusChange: (radius: number) => void;
  userLocation?: { lat: number; lng: number } | null;
  locationAccuracy?: number | null;
  locationStatus?: 'locating' | 'ready' | 'denied' | 'unavailable';
  onRequestLocation?: () => void;
  selectedBusRoute?: string | null;
  onBusRouteSelect?: (routeId: string | null) => void;
  activeBookingSpot?: ParkingSpot | null;
  onExitNavigation: () => void;
  onOpenBayDetails: (spot: ParkingSpot) => void;
  publicLots?: PublicParkingLot[];
  selectedPublicLot?: PublicParkingLot | null;
  onPublicLotClick?: (lot: PublicParkingLot) => void;
}

interface MapTarget {
  lat?: number;
  lng?: number;
  zoom?: number;
  animate?: boolean;
  timestamp?: number;
  bounds?: [[number, number], [number, number]];
}

// ---- Map View Controller: Handles programmatic smooth pans, flies, and bounding box fits ----
function MapViewController({ target }: { target: MapTarget | null }) {
  const map = useMap();

  useEffect(() => {
    const observer = new ResizeObserver(() => map.invalidateSize({ pan: false }));
    observer.observe(map.getContainer());
    return () => observer.disconnect();
  }, [map]);

  useEffect(() => {
    if (!target) return;
    if (target.bounds) {
      map.fitBounds(target.bounds, {
        padding: [60, 60],
        maxZoom: 16,
        animate: target.animate !== false,
      });
      return;
    }
    if (target.lat !== undefined && target.lng !== undefined) {
      if (target.zoom !== undefined) {
        if (target.animate === false) {
          map.setView([target.lat, target.lng], target.zoom);
        } else {
          map.flyTo([target.lat, target.lng], target.zoom, {
            duration: 0.6,
            easeLinearity: 0.3,
          });
        }
      } else {
        map.panTo([target.lat, target.lng], {
          animate: true,
          duration: 0.35,
        });
      }
    }
  }, [target, map]);

  return null;
}

// ---- Map Zoom Listener for Clustering ----
function MapZoomListener({ onZoom }: { onZoom: (zoom: number) => void }) {
  const map = useMap();

  useEffect(() => {
    onZoom(map.getZoom());
    const handleZoomEnd = () => onZoom(map.getZoom());
    map.on('zoomend', handleZoomEnd);
    return () => {
      map.off('zoomend', handleZoomEnd);
    };
  }, [map, onZoom]);

  return null;
}

// ---- Custom Panes ----
function RailPane() {
  const map = useMap();
  useEffect(() => {
    if (!map.getPane('railPane')) {
      const pane = map.createPane('railPane');
      pane.style.zIndex = '350';
    }
  }, [map]);
  return null;
}

function StationPane() {
  const map = useMap();
  useEffect(() => {
    if (!map.getPane('stationPane')) {
      const pane = map.createPane('stationPane');
      pane.style.zIndex = '450';
    }
  }, [map]);
  return null;
}

function UserLocationPane() {
  const map = useMap();
  useEffect(() => {
    if (!map.getPane('userLocationPane')) {
      const pane = map.createPane('userLocationPane');
      pane.style.zIndex = '500';
    }
  }, [map]);
  return null;
}

function LiveVehiclePane() {
  const map = useMap();
  useEffect(() => {
    if (!map.getPane('liveVehiclePane')) {
      const pane = map.createPane('liveVehiclePane');
      pane.style.zIndex = '420';
    }
  }, [map]);
  return null;
}

function createLiveBusIcon(bearing: number = 0, routeId: string = '') {
  const safeBearing = Math.round(bearing || 0);
  const safeRoute = (routeId || 'FEEDER').trim();
  return L.divIcon({
    className: 'custom-live-bus-icon',
    html: `
      <div class="live-transit-bus-marker">
        <div class="live-bus-body" style="transform: rotate(${safeBearing}deg);">
          <div class="live-bus-pointer"></div>
          <div class="live-bus-glyph" style="display:flex;align-items:center;justify-content:center;">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" style="color: #FFFFFF;"><path d="M8 6v6"/><path d="M15 6v6"/><path d="M2 12h19.6"/><path d="M18 18h3s.5-1.7.8-2.8c.1-.4.2-.8.2-1.2 0-.6-.1-1.1-.3-1.6l-1.3-4.1C18.1 7.2 17.1 6 15.9 6H6.1C4.9 6 3.9 7.2 3.6 8.3L2.3 12.4c-.2.5-.3 1-.3 1.6 0 .4.1.8.2 1.2.3 1.1.8 2.8.8 2.8h3"/><circle cx="7" cy="18" r="2"/><path d="M9 18h5"/><circle cx="16" cy="18" r="2"/></svg>
          </div>
        </div>
        <div class="live-bus-badge-label">${safeRoute}</div>
      </div>
    `,
    iconSize: [40, 48],
    iconAnchor: [20, 24],
    popupAnchor: [0, -20],
  });
}

function createBusStopIcon(stopName: string, color: string = '#008716'): L.DivIcon {
  return L.divIcon({
    className: 'rapid-bus-stop-icon',
    html: `<div class="bus-stop-dot" style="background-color: ${color};" title="${stopName}"></div>`,
    iconSize: [14, 14],
    iconAnchor: [7, 7],
    popupAnchor: [0, -7],
  });
}

const MAP_PANEL_BASE_CLASS =
  'absolute inset-x-0 bottom-0 z-[1001] max-h-[calc(100%-3.75rem)] rounded-t-2xl border-t sm:inset-x-auto sm:bottom-auto sm:top-[64px] sm:right-3 sm:max-h-[calc(100%-5rem)] sm:rounded-2xl sm:border flex flex-col overflow-hidden bg-white/96 dark:bg-[#1c1c1e]/96 backdrop-blur-xl border-slate-200/90 dark:border-white/12 shadow-2xl dark:shadow-[0_16px_44px_rgba(0,0,0,0.65)] animate-slide-up';

interface BusRouteListRowProps {
  route: RapidBusRoute;
  selected: boolean;
  liveCount: number;
  subtitle?: string;
  highlighted?: boolean;
  onSelect: () => void;
}

/** Shared selectable bus route row for the Rapid KL bus routes sheet/popover. */
function BusRouteListRow({
  route,
  selected,
  liveCount,
  subtitle,
  highlighted = false,
  onSelect,
}: BusRouteListRowProps) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`w-full min-h-[44px] sm:min-h-0 text-left px-3 py-2 sm:py-1.5 text-xs rounded-xl transition-colors flex items-center justify-between gap-2 ${
        selected
          ? 'bg-emerald-600 text-white font-bold shadow-xs'
          : highlighted
          ? 'bg-emerald-50/80 dark:bg-emerald-500/12 hover:bg-emerald-100/80 dark:hover:bg-emerald-500/20 text-slate-800 dark:text-zinc-100'
          : 'text-slate-700 dark:text-zinc-200 hover:bg-slate-100/80 dark:hover:bg-white/10'
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold shrink-0 ${
              selected
                ? 'bg-emerald-800 text-white'
                : highlighted
                ? 'bg-emerald-200/90 dark:bg-emerald-500/30 text-emerald-900 dark:text-emerald-200'
                : 'bg-slate-100 dark:bg-white/10 text-slate-700 dark:text-zinc-200'
            }`}
          >
            {route.shortName}
          </span>
          <span className={`truncate ${highlighted ? 'font-semibold' : 'font-medium'}`}>
            {route.longName}
          </span>
        </div>
        {subtitle && (
          <div
            className={`text-[10px] mt-0.5 truncate ${
              selected ? 'text-emerald-100' : 'text-emerald-700 dark:text-emerald-300'
            }`}
          >
            {subtitle}
          </div>
        )}
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {liveCount > 0 && (
          <span
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${
              selected
                ? 'bg-white/20 text-white'
                : 'bg-emerald-50 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
            }`}
          >
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
            {liveCount} live
          </span>
        )}
        <span
          className={`text-[10px] ${
            highlighted ? 'font-bold' : 'font-mono'
          } ${selected ? 'text-emerald-100' : 'text-slate-400 dark:text-zinc-400'}`}
        >
          {highlighted ? 'Select' : `${route.stops?.length || 0} stops`}
        </span>
      </div>
    </button>
  );
}

// ---- Line Control Panel (GTFS Rail Lines Toggle) ----
interface LineControlPanelProps {
  visibleLines: Record<string, boolean>;
  lineColorsByRoute?: Record<string, string>;
  onToggle: (routeName: string) => void;
  onToggleAll: (showAll: boolean) => void;
  onClose: () => void;
  isLoading?: boolean;
}

function LineControlPanel({
  visibleLines,
  lineColorsByRoute,
  onToggle,
  onToggleAll,
  onClose,
  isLoading = false,
}: LineControlPanelProps) {
  const lineDisplayNames: Record<string, string> = {
    AGL: 'Ampang Line (LRT)',
    AG: 'Ampang Line (LRT)',
    SPL: 'Sri Petaling Line (LRT)',
    SP: 'Sri Petaling Line (LRT)',
    PH: 'Sri Petaling Line (LRT)',
    KJL: 'Kelana Jaya Line (LRT)',
    KJ: 'Kelana Jaya Line (LRT)',
    MRL: 'KL Monorail',
    MR: 'KL Monorail',
    KGL: 'Kajang Line (MRT)',
    KG: 'Kajang Line (MRT)',
    PYL: 'Putrajaya Line (MRT)',
    PY: 'Putrajaya Line (MRT)',
    BRT: 'BRT Sunway Line',
    SAL: 'Shah Alam Line (LRT3)',
    SA: 'Shah Alam Line (LRT3)',
  };

  const fallbackLineColors: Record<string, string> = {
    AGL: '#F59E0B',
    AG: '#F59E0B',
    SPL: '#8E2A4E',
    SP: '#8E2A4E',
    PH: '#8E2A4E',
    KJL: '#D9248A',
    KJ: '#D9248A',
    MRL: '#84BD00',
    MR: '#84BD00',
    KGL: '#059669',
    KG: '#059669',
    PYL: '#FFCD00',
    PY: '#FFCD00',
    BRT: '#115740',
    SAL: '#FF00FF',
    SA: '#FF00FF',
  };

  const routes = Object.keys(visibleLines);
  const allVisible = routes.length > 0 && routes.every((route) => visibleLines[route] !== false);

  return (
    <div
      id="rail-lines-panel"
      data-map-control
      role="dialog"
      aria-label="Rail lines filter"
      className={`line-control-panel ${MAP_PANEL_BASE_CLASS} sm:w-[272px] text-xs`}
    >
      <div
        className="sm:hidden w-9 h-1 rounded-full bg-slate-300 dark:bg-white/25 mx-auto mt-2 shrink-0"
        aria-hidden="true"
      />
      <div className="flex items-center justify-between gap-2 px-4 py-2.5 sm:px-3.5 border-b border-slate-100 dark:border-white/10 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Layers className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
          <h3 className="font-bold text-slate-900 dark:text-white text-sm truncate">Rail Lines</h3>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {routes.length > 0 && (
            <button
              type="button"
              onClick={() => onToggleAll(!allVisible)}
              className="inline-flex items-center justify-center px-2.5 py-1 sm:min-h-8 rounded-lg text-[11px] font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-500/15 transition-colors"
            >
              {allVisible ? 'Hide all' : 'Show all'}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center justify-center min-h-8 min-w-8 rounded-lg text-slate-400 hover:text-slate-600 dark:text-zinc-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/10 transition-colors"
            aria-label="Close rail lines filter"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
        {isLoading && routes.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-6 text-xs text-slate-500 dark:text-zinc-400">
            <Loader2 className="w-4 h-4 animate-spin text-blue-600 dark:text-blue-400" />
            <span>Loading rail lines...</span>
          </div>
        ) : routes.length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-500 dark:text-zinc-400">
            No rail lines available
          </div>
        ) : (
          <div className="space-y-1">
            {routes.map((routeName) => {
              const isChecked = visibleLines[routeName] !== false;
              const displayName = lineDisplayNames[routeName] || routeName;
              const color = lineColorsByRoute?.[routeName] || fallbackLineColors[routeName] || '#3388ff';

              return (
                <label
                  key={routeName}
                  className="flex items-center gap-2.5 min-h-[44px] sm:min-h-0 px-2.5 py-2 sm:py-1.5 rounded-xl cursor-pointer hover:bg-slate-100/80 dark:hover:bg-white/10 transition-colors select-none"
                >
                  <span
                    className="w-3 h-3 rounded-full shrink-0 shadow-xs ring-1 ring-black/10 dark:ring-white/15"
                    style={{ backgroundColor: color }}
                  />
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onChange={() => onToggle(routeName)}
                    style={{ minHeight: '16px' }}
                    className="w-4 h-4 shrink-0 rounded border-slate-300 dark:border-white/25 text-blue-600 focus:ring-blue-500/30 focus:ring-2 accent-blue-600"
                  />
                  <span
                    className={`text-[13px] sm:text-xs font-medium leading-tight ${
                      isChecked
                        ? 'text-slate-800 dark:text-zinc-100'
                        : 'text-slate-400 dark:text-zinc-500'
                    }`}
                  >
                    {displayName}
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

// ---- Map Legend Modal ----
interface MapLegendModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const LEGEND_RAIL_LINES = [
  { name: 'Kelana Jaya', color: '#D9248A', badge: 'LRT' },
  { name: 'Ampang', color: '#F59E0B', badge: 'LRT' },
  { name: 'Sri Petaling', color: '#8E2A4E', badge: 'LRT' },
  { name: 'Kajang', color: '#059669', badge: 'MRT' },
  { name: 'Putrajaya', color: '#FFCD00', badge: 'MRT' },
  { name: 'KL Monorail', color: '#84BD00', badge: 'MR' },
  { name: 'BRT Sunway', color: '#115740', badge: 'BRT' },
  { name: 'Shah Alam', color: '#FF00FF', badge: 'LRT3' },
];

function MapLegendModal({ isOpen, onClose }: MapLegendModalProps) {
  if (!isOpen) return null;

  return (
    <div
      id="map-legend-modal"
      data-map-control
      role="dialog"
      aria-label="Map legend"
      className={`map-legend-modal ${MAP_PANEL_BASE_CLASS} sm:w-[368px] text-xs`}
    >
      <div
        className="sm:hidden w-9 h-1 rounded-full bg-slate-300 dark:bg-white/25 mx-auto mt-2 shrink-0"
        aria-hidden="true"
      />
      <div className="flex items-center justify-between gap-2 px-4 py-2.5 sm:px-4 border-b border-slate-100 dark:border-white/10 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
          <h3 className="font-bold text-slate-900 dark:text-white text-sm truncate">Map Legend</h3>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex items-center justify-center min-h-8 min-w-8 rounded-lg text-slate-400 hover:text-slate-600 dark:text-zinc-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/10 transition-colors"
          aria-label="Close map legend"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 space-y-4">
        {/* Section 1: Rail Stations */}
        <div className="space-y-2">
          <span className="text-[10px] font-bold text-slate-400 dark:text-zinc-400 uppercase tracking-wider">
            Rail Stations
          </span>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="p-2.5 rounded-xl bg-slate-50/90 dark:bg-white/5 border border-slate-100 dark:border-white/10 flex items-center gap-2.5">
              <div className="w-[22px] h-[22px] rounded-full bg-[#D9248A] border-[3.5px] border-white shadow-[0_2px_6px_rgba(0,0,0,0.2)] flex items-center justify-center shrink-0">
                <div className="w-[7px] h-[7px] rounded-full bg-white" />
              </div>
              <div className="min-w-0">
                <div className="font-bold text-slate-800 dark:text-zinc-100 text-[11px]">Station</div>
                <div className="text-[10px] text-slate-500 dark:text-zinc-400 leading-snug">
                  Single-line LRT / MRT / Monorail
                </div>
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-slate-50/90 dark:bg-white/5 border border-slate-100 dark:border-white/10 flex items-center gap-2.5">
              <div
                className="w-[22px] h-[22px] rounded-full border-[3.5px] border-white shadow-[0_2px_6px_rgba(0,0,0,0.2)] flex items-center justify-center shrink-0"
                style={{ background: 'conic-gradient(#F59E0B 0deg 120deg, #8E2A4E 120deg 240deg, #D9248A 240deg 360deg)' }}
              >
                <div className="w-[7px] h-[7px] rounded-full bg-white" />
              </div>
              <div className="min-w-0">
                <div className="font-bold text-slate-800 dark:text-zinc-100 text-[11px]">Interchange</div>
                <div className="text-[10px] text-slate-500 dark:text-zinc-400 leading-snug">
                  Multi-line hub or shared track
                </div>
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-slate-50/90 dark:bg-white/5 border border-slate-100 dark:border-white/10 flex items-center gap-2.5">
              <div
                className="w-[22px] h-[22px] rounded-full bg-[#D9248A] border-[3.5px] border-white flex items-center justify-center shrink-0"
                style={{ boxShadow: '0 0 0 4px rgba(217,36,138,0.28), 0 0 0 1.5px #D9248A, 0 2px 6px rgba(0,0,0,0.2)' }}
              >
                <div className="w-[7px] h-[7px] rounded-full bg-white" />
              </div>
              <div className="min-w-0">
                <div className="font-bold text-slate-800 dark:text-zinc-100 text-[11px]">Selected Station</div>
                <div className="text-[10px] text-slate-500 dark:text-zinc-400 leading-snug">
                  Line-color halo &amp; ripple pulse
                </div>
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-slate-50/90 dark:bg-white/5 border border-slate-100 dark:border-white/10 flex items-center gap-2.5">
              <div className="w-[26px] h-[26px] rounded-full bg-[#0f172a] border-[2.5px] border-[#14b8a6]/75 shadow-sm flex items-center justify-center text-[10px] font-extrabold text-white shrink-0">
                12
              </div>
              <div className="min-w-0">
                <div className="font-bold text-slate-800 dark:text-zinc-100 text-[11px]">Cluster</div>
                <div className="text-[10px] text-slate-500 dark:text-zinc-400 leading-snug">
                  Grouped when zoomed out
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Section 2: Parking & Location */}
        <div className="space-y-2 border-t border-slate-100 dark:border-white/10 pt-3.5">
          <span className="text-[10px] font-bold text-slate-400 dark:text-zinc-400 uppercase tracking-wider">
            Parking &amp; Location
          </span>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="p-2.5 rounded-xl bg-slate-50/90 dark:bg-white/5 border border-slate-100 dark:border-white/10 flex items-center gap-2.5">
              <div className="w-[26px] h-[26px] rounded-[8px] border-[1.5px] border-slate-500 bg-white text-slate-700 shadow-xs flex items-center justify-center shrink-0">
                <Car className="w-3.5 h-3.5" />
              </div>
              <div className="min-w-0">
                <div className="font-bold text-slate-800 dark:text-zinc-100 text-[11px]">Private Bay</div>
                <div className="text-[10px] text-slate-500 dark:text-zinc-400 leading-snug">
                  Bookable host parking bay
                </div>
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-slate-50/90 dark:bg-white/5 border border-slate-100 dark:border-white/10 flex items-center gap-2.5">
              <div className="w-[26px] h-[26px] rounded-[8px] border-2 border-white bg-[#0071e3] text-white shadow-sm ring-1 ring-black/10 dark:ring-white/15 flex items-center justify-center shrink-0">
                <Car className="w-3.5 h-3.5" />
              </div>
              <div className="min-w-0">
                <div className="font-bold text-slate-800 dark:text-zinc-100 text-[11px]">Selected / Reserved</div>
                <div className="text-[10px] text-slate-500 dark:text-zinc-400 leading-snug">
                  Active booking or selected bay
                </div>
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-slate-50/90 dark:bg-white/5 border border-slate-100 dark:border-white/10 sm:col-span-2 space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#6366f1] text-white border border-white/90 shadow-xs text-[10px] font-extrabold leading-tight">
                  <Car className="w-2.5 h-2.5" />
                  12 bays
                </span>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#f59e0b] text-white border border-white/90 shadow-xs text-[10px] font-extrabold leading-tight">
                  <Car className="w-2.5 h-2.5" />
                  3 bays
                </span>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#ef4444] text-white border border-white/90 shadow-xs text-[10px] font-extrabold leading-tight">
                  <Car className="w-2.5 h-2.5" />
                  FULL
                </span>
              </div>
              <div>
                <div className="font-bold text-slate-800 dark:text-zinc-100 text-[11px]">Public Drive-In Lots</div>
                <div className="text-[10px] text-slate-500 dark:text-zinc-400 leading-snug">
                  Live availability · Indigo open, amber low (≤5), red full
                </div>
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-slate-50/90 dark:bg-white/5 border border-slate-100 dark:border-white/10 flex items-center gap-2.5">
              <div className="w-6 h-6 rounded-full bg-[#007aff]/20 flex items-center justify-center shrink-0">
                <div className="w-3 h-3 rounded-full bg-[#007aff] border-2 border-white shadow-xs" />
              </div>
              <div className="min-w-0">
                <div className="font-bold text-slate-800 dark:text-zinc-100 text-[11px]">Your Location</div>
                <div className="text-[10px] text-slate-500 dark:text-zinc-400 leading-snug">
                  Current GPS position
                </div>
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-slate-50/90 dark:bg-white/5 border border-slate-100 dark:border-white/10 flex items-center gap-2.5">
              <div className="w-6 h-6 rounded-full border-2 border-dashed border-[#14B8A6] bg-[#14B8A6]/10 shrink-0" />
              <div className="min-w-0">
                <div className="font-bold text-slate-800 dark:text-zinc-100 text-[11px]">Search Radius</div>
                <div className="text-[10px] text-slate-500 dark:text-zinc-400 leading-snug">
                  Active radius around station
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Section 3: Bus Routes & Live Feeders */}
        <div className="space-y-2 border-t border-slate-100 dark:border-white/10 pt-3.5">
          <span className="text-[10px] font-bold text-slate-400 dark:text-zinc-400 uppercase tracking-wider">
            Bus Routes &amp; Live Feeders
          </span>
          <div className="grid grid-cols-1 gap-2">
            <div className="p-2.5 rounded-xl bg-emerald-50/70 dark:bg-emerald-500/10 border border-emerald-200/80 dark:border-emerald-500/25 flex items-center gap-3">
              <div className="flex flex-col items-center shrink-0 pt-1">
                <div className="relative w-6 h-6 rounded-full bg-[#059669] border-2 border-white shadow-sm flex items-center justify-center">
                  <span
                    className="absolute -top-1.5 left-1/2 -translate-x-1/2 w-0 h-0 border-l-[4px] border-r-[4px] border-b-[6px] border-l-transparent border-r-transparent border-b-[#059669]"
                    aria-hidden="true"
                  />
                  <Bus className="w-3 h-3 text-white" />
                </div>
                <span className="mt-0.5 px-1 rounded bg-slate-900 text-white font-mono text-[8px] font-bold leading-tight">
                  T780
                </span>
              </div>
              <div className="min-w-0">
                <div className="font-bold text-slate-800 dark:text-zinc-100 text-[11px] flex items-center gap-1.5">
                  <span>Live Feeder Bus</span>
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                </div>
                <div className="text-[10px] text-slate-500 dark:text-zinc-400 leading-snug">
                  Real-time GPS vehicle (visible when a bus route is selected)
                </div>
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-slate-50/90 dark:bg-white/5 border border-slate-100 dark:border-white/10 flex items-center gap-3">
              <div className="relative w-8 h-3 flex items-center justify-center shrink-0">
                <span className="w-full h-1.5 rounded-full bg-[#008716] ring-2 ring-white shadow-xs" />
                <span className="absolute w-2.5 h-2.5 rounded-full bg-[#008716] border-[1.5px] border-white shadow-xs" />
              </div>
              <div className="min-w-0">
                <div className="font-bold text-slate-800 dark:text-zinc-100 text-[11px]">Bus Route &amp; Stops</div>
                <div className="text-[10px] text-slate-500 dark:text-zinc-400 leading-snug">
                  Road path &amp; stops for selected Rapid KL route
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Section 4: Rail Lines */}
        <div className="space-y-2 border-t border-slate-100 dark:border-white/10 pt-3.5">
          <span className="text-[10px] font-bold text-slate-400 dark:text-zinc-400 uppercase tracking-wider">
            Rail Lines
          </span>
          <div className="grid grid-cols-2 gap-1.5 text-[11px]">
            {LEGEND_RAIL_LINES.map((line) => (
              <div
                key={line.name}
                className="flex items-center gap-2 p-1.5 rounded-lg bg-slate-50/70 dark:bg-white/5"
              >
                <span
                  className="w-3 h-3 rounded-full shrink-0 shadow-xs ring-1 ring-black/10 dark:ring-white/15"
                  style={{ backgroundColor: line.color }}
                />
                <span className="font-medium text-slate-700 dark:text-zinc-200 truncate">
                  {line.name}
                </span>
                <span className="ml-auto shrink-0 rounded px-1 py-0.5 text-[9px] font-bold bg-slate-200/80 dark:bg-white/10 text-slate-600 dark:text-zinc-300">
                  {line.badge}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---- Main CommuterMap Component ----
export default function CommuterMap({
  spots,
  onStationSelect,
  selectedStation,
  selectedStationCoords,
  selectedStationId,
  selectedSpot,
  onSpotClick,
  distanceRadius,
  onDistanceRadiusChange,
  userLocation,
  locationAccuracy,
  locationStatus,
  onRequestLocation,
  selectedBusRoute,
  onBusRouteSelect,
  activeBookingSpot,
  onExitNavigation,
  onOpenBayDetails,
  publicLots,
  selectedPublicLot,
  onPublicLotClick,
}: CommuterMapProps) {
  const klCenter: [number, number] = [3.1390, 101.6869];
  // Basemap follows the app appearance: CARTO ships matched light/dark styles,
  // which reads far better than inverting light tiles with a CSS filter.
  const { isDark } = useTheme();
  const basemapStyle = isDark ? 'dark_all' : 'light_all';
  const [mapTarget, setMapTarget] = useState<MapTarget | null>(null);
  const [currentZoom, setCurrentZoom] = useState(12);
  const [openPanel, setOpenPanel] = useState<'stations' | 'lines' | 'legend' | 'busRoutes' | null>(null);
  const [stationFilter, setStationFilter] = useState('');
  const [dismissedStation, setDismissedStation] = useState<string | null>(null);
  const popupTimerRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    return () => {
      if (popupTimerRef.current) {
        clearTimeout(popupTimerRef.current);
      }
    };
  }, []);

  // Active Station Details popup state (guaranteed to render independently of marker re-renders)
  const [activeStationPopup, setActiveStationPopup] = useState<{
    name: string;
    network: string;
    lat: number;
    lng: number;
    code?: string;
  } | null>(null);

  // Target parking spot: either currently selected bay or user's active reservation
  const targetSpot = selectedSpot;
  const bayCoords = resolveSpotCoordinates(targetSpot);
  const reservedCoords = resolveSpotCoordinates(activeBookingSpot);

  // ---- Driving Route from Current Location to Parking Bay ----
  const [drivingRoute, setDrivingRoute] = useState<DrivingRouteResult | null>(null);
  const [isLoadingDrivingRoute, setIsLoadingDrivingRoute] = useState<boolean>(false);
  const [journeyTab, setJourneyTab] = useState<'drive' | 'transit'>('drive');
  const [showDirections, setShowDirections] = useState(false);

  // ---- GTFS-Realtime Live Moving Transit Vehicles Layer ----
  const [showLiveBuses] = useState<boolean>(true);
  const [liveBusesData, setLiveBusesData] = useState<RealtimeGeoJsonCollection | null>(null);
  const [isLoadingLiveBuses, setIsLoadingLiveBuses] = useState<boolean>(false);

  // Selective Bus Route State (controlled or uncontrolled)
  const [internalBusRoute, setInternalBusRoute] = useState<string | null>(null);
  const effectiveBusRoute = selectedBusRoute !== undefined ? selectedBusRoute : internalBusRoute;
  const [busRouteSearch, setBusRouteSearch] = useState('');

  // ── OpenTripPlanner Linear Multimodal Itinerary Engine State ──
  const [linearPlan, setLinearPlan] = useState<MultimodalPlanResult | null>(null);
  const [activeItineraryId, setActiveItineraryId] = useState<string>('');
  const [focusedLegIndex, setFocusedLegIndex] = useState<number | null>(null);

  const [preference] = useState<CommuterPreference>('balanced');
  const [isLoadingLinearPlan, setIsLoadingLinearPlan] = useState<boolean>(false);

  useEffect(() => {
    setJourneyTab('drive');
    setShowDirections(false);
    setFocusedLegIndex(null);
    setOpenPanel(null);
  }, [targetSpot?.id]);

  // Automatically plan multimodal journey when spot or station changes
  useEffect(() => {
    setLinearPlan(null);
    setFocusedLegIndex(null);
    if (!targetSpot || !bayCoords) {
      setIsLoadingLinearPlan(false);
      return;
    }

    let isSubscribed = true;
    setIsLoadingLinearPlan(true);

    const stationName = selectedStation || targetSpot.stationName || targetSpot.station;
    const station = selectedStationCoords ?? resolveCanonicalStation(stationName, bayCoords);

    planMultimodalJourney(
      {
        name: targetSpot.name || `Bay ${targetSpot.parkingLabel}`,
        ...bayCoords,
        address: targetSpot.address,
      },
      station && stationName
        ? { name: stationName, lat: station.lat, lng: station.lng }
        : null,
      liveBusesData?.features?.map((f) => ({
        id: f.properties.vehicleId,
        vehicleId: f.properties.vehicleId,
        licensePlate: f.properties.licensePlate,
        routeId: f.properties.routeId,
        latitude: f.geometry.coordinates[1],
        longitude: f.geometry.coordinates[0],
        bearing: f.properties.bearing,
        speedKmh: f.properties.speedKmh,
        distanceMeters: undefined,
        estimatedArrivalMinutes: 3,
        timestamp: new Date().toISOString(),
        agency: 'prasarana',
        category: 'rapid-bus-mrtfeeder',
      })),
      preference,
    )
      .then((plan) => {
        if (!isSubscribed) return;
        setLinearPlan(plan);
        setActiveItineraryId(plan.recommendedItinerary.id);
      })
      .catch((err) => console.warn('[CommuterMap] Linear plan error:', err))
      .finally(() => {
        if (isSubscribed) setIsLoadingLinearPlan(false);
      });

    return () => {
      isSubscribed = false;
    };
  }, [
    targetSpot?.id,
    targetSpot?.lat,
    targetSpot?.lng,
    targetSpot?.latitude,
    targetSpot?.longitude,
    selectedStation,
    selectedStationCoords?.lat,
    selectedStationCoords?.lng,
    preference,
  ]);

  const activeItinerary = useMemo(() => {
    if (!linearPlan) return null;
    return (
      linearPlan.allItineraries.find((it) => it.id === activeItineraryId) ||
      linearPlan.recommendedItinerary
    );
  }, [linearPlan, activeItineraryId]);

  const handleSetBusRoute = (route: string | null) => {
    setInternalBusRoute(route);
    onBusRouteSelect?.(route);
  };

  // Filtered live vehicles: ONLY return vehicles when a specific bus route is selected!
  // When no route is selected, return [] so ZERO bus markers clutter the map by default!
  const displayVehicles = useMemo(() => {
    if (!liveBusesData?.features || !effectiveBusRoute) return [];
    const target = effectiveBusRoute.trim().toUpperCase();
    const normTarget = normalizeBusRouteCode(target);
    return liveBusesData.features.filter((f) => {
      const r = (f.properties?.routeId || '').trim().toUpperCase();
      return r === target || (normTarget && normalizeBusRouteCode(r) === normTarget);
    });
  }, [liveBusesData, effectiveBusRoute]);

  // Active selected Rapid Bus KL / MRT Feeder route details (road polyline coordinates and bus stops from GTFS, with fallback)
  const activeRouteDetails = useMemo<RapidBusRoute | null>(() => {
    if (!effectiveBusRoute) return null;
    const staticMatch = getRapidBusRoute(effectiveBusRoute);
    if (staticMatch && staticMatch.coordinates && staticMatch.coordinates.length > 0) {
      return staticMatch;
    }

    // Fallback: if a live route is not in static GTFS, construct a connecting route path from station + live buses
    const pts: [number, number][] = [];
    if (activeStationPopup) {
      pts.push([activeStationPopup.lat, activeStationPopup.lng]);
    } else if (selectedStationCoords) {
      pts.push([selectedStationCoords.lat, selectedStationCoords.lng]);
    }
    displayVehicles.forEach((f) => {
      const c = f.geometry?.coordinates;
      if (c && c.length >= 2) {
        pts.push([c[1], c[0]]);
      }
    });
    if (pts.length >= 2) {
      return {
        routeId: effectiveBusRoute,
        shortName: effectiveBusRoute,
        longName: selectedStation ? `Feeder Route ${effectiveBusRoute} (${selectedStation})` : `Rapid KL Route ${effectiveBusRoute}`,
        color: '#008716',
        shapeId: null,
        coordinates: pts,
        stops: [],
        connectedStations: selectedStation ? [selectedStation.toUpperCase()] : [],
      };
    }
    return staticMatch;
  }, [effectiveBusRoute, displayVehicles, activeStationPopup, selectedStationCoords, selectedStation]);

  // All Rapid Bus KL + MRT Feeder routes from static GTFS
  const allStaticRoutes = useMemo(() => {
    return getAllRapidBusRoutes();
  }, []);

  // Distinct bus routes currently operating in live telemetry
  const availableBusRoutes = useMemo(() => {
    if (!liveBusesData?.features) return [];
    const counts = new Map<string, number>();
    liveBusesData.features.forEach((f) => {
      const r = (f.properties?.routeId || '').trim().toUpperCase();
      if (r) {
        counts.set(r, (counts.get(r) || 0) + 1);
      }
    });
    return Array.from(counts.entries())
      .map(([routeId, count]) => ({ routeId, count }))
      .sort((a, b) => a.routeId.localeCompare(b.routeId, undefined, { numeric: true }));
  }, [liveBusesData]);

  // Fast lookup map of live vehicle counts by route short name / normalized code
  const liveBusCounts = useMemo(() => {
    const counts = new Map<string, number>();
    availableBusRoutes.forEach(({ routeId, count }) => {
      const exact = routeId.trim().toUpperCase();
      if (exact) {
        counts.set(exact, (counts.get(exact) || 0) + count);
      }
      const norm = normalizeBusRouteCode(exact);
      if (norm && norm !== exact) {
        counts.set(norm, (counts.get(norm) || 0) + count);
      }
    });
    return counts;
  }, [availableBusRoutes]);

  const getLiveBusCount = (shortName: string, routeId: string) => {
    const upperShort = shortName.trim().toUpperCase();
    const upperId = routeId.trim().toUpperCase();
    const normShort = normalizeBusRouteCode(upperShort);
    return (
      liveBusCounts.get(upperShort) ??
      liveBusCounts.get(upperId) ??
      (normShort ? liveBusCounts.get(normShort) : undefined) ??
      0
    );
  };

  const trimmedBusSearch = busRouteSearch.trim().toLowerCase();
  const filteredBusRoutes = useMemo(() => {
    if (!trimmedBusSearch) return allStaticRoutes;
    return allStaticRoutes.filter(
      (r) =>
        r.shortName.toLowerCase().includes(trimmedBusSearch) ||
        r.longName.toLowerCase().includes(trimmedBusSearch) ||
        r.connectedStations?.some((s) => s.toLowerCase().includes(trimmedBusSearch)),
    );
  }, [allStaticRoutes, trimmedBusSearch]);

  const focusBusRouteOnMap = (routeId: string) => {
    const routeData = getRapidBusRoute(routeId);
    const normTarget = normalizeBusRouteCode(routeId);
    const matchedVehicles =
      liveBusesData?.features?.filter((f) => {
        const r = (f.properties?.routeId || '').trim().toUpperCase();
        return r === routeId.trim().toUpperCase() || (normTarget && normalizeBusRouteCode(r) === normTarget);
      }) || [];

    const allPoints: [number, number][] = [];
    if (routeData?.coordinates && routeData.coordinates.length > 0) {
      routeData.coordinates.forEach(([lat, lng]) => allPoints.push([lat, lng]));
    }
    matchedVehicles.forEach((f) => {
      const c = f.geometry?.coordinates;
      if (c && c.length >= 2) allPoints.push([c[1], c[0]]);
    });

    if (allPoints.length >= 2) {
      let minLat = 90;
      let maxLat = -90;
      let minLng = 180;
      let maxLng = -180;
      allPoints.forEach(([lat, lng]) => {
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
      });

      setMapTarget({
        lat: (minLat + maxLat) / 2,
        lng: (minLng + maxLng) / 2,
        bounds: [
          [minLat, minLng],
          [maxLat, maxLng],
        ],
        animate: true,
        timestamp: Date.now(),
      });
      return;
    }

    if (allPoints.length === 1) {
      setMapTarget({
        lat: allPoints[0][0],
        lng: allPoints[0][1],
        zoom: 15,
        animate: true,
        timestamp: Date.now(),
      });
    }
  };

  const lastFocusedBusRouteRef = useRef<string | null>(null);
  useEffect(() => {
    if (targetSpot || !effectiveBusRoute) {
      lastFocusedBusRouteRef.current = null;
      return;
    }
    if (lastFocusedBusRouteRef.current !== effectiveBusRoute) {
      lastFocusedBusRouteRef.current = effectiveBusRoute;
      focusBusRouteOnMap(effectiveBusRoute);
    }
  }, [effectiveBusRoute, targetSpot?.id]);

  const handleSelectRoute = (routeId: string | null) => {
    handleSetBusRoute(routeId);
    setOpenPanel(null);
    setBusRouteSearch('');

    if (!routeId) return;
    lastFocusedBusRouteRef.current = routeId;
    focusBusRouteOnMap(routeId);
  };

  useEffect(() => {
    if (!showLiveBuses) return;

    let isSubscribed = true;
    const fetchLiveBuses = async () => {
      try {
        setIsLoadingLiveBuses(true);
        const data = await getRealtimeVehiclesGeoJson('prasarana', 'rapid-bus-mrtfeeder');
        if (isSubscribed) {
          setLiveBusesData(data);
        }
      } catch (err: any) {
        if (isSubscribed) {
          console.warn('[CommuterMap] Failed to load live GTFS-R vehicles:', err);
        }
      } finally {
        if (isSubscribed) {
          setIsLoadingLiveBuses(false);
        }
      }
    };

    fetchLiveBuses();
    // Refresh every 30 seconds to sync with data.gov.my 30s broadcast cycle
    const interval = setInterval(fetchLiveBuses, 30000);

    return () => {
      isSubscribed = false;
      clearInterval(interval);
    };
  }, [showLiveBuses]);

  // Local fallback location watcher if parent does not provide userLocation
  const [localLocation, setLocalLocation] = useState<{ lat: number; lng: number } | null>(null);
  const [localAccuracy, setLocalAccuracy] = useState<number | null>(null);
  const [localStatus, setLocalStatus] = useState<'locating' | 'ready' | 'denied' | 'unavailable'>('locating');

  useEffect(() => {
    if (userLocation !== undefined) return;

    let isActive = true;
    let stopWatching: (() => void) | undefined;
    setLocalStatus('locating');

    void watchDeviceLocation(
      (pos) => {
        if (!isActive) return;
        setLocalLocation({ lat: pos.lat, lng: pos.lng });
        setLocalAccuracy(pos.accuracy);
        setLocalStatus('ready');
      },
      (err) => {
        if (!isActive) return;
        setLocalStatus(err?.code === 1 ? 'denied' : 'unavailable');
      },
    ).then((stop) => {
      if (isActive) stopWatching = stop;
      else stop();
    });

    return () => {
      isActive = false;
      stopWatching?.();
    };
  }, [userLocation]);

  const effectiveUserLocation = userLocation ?? localLocation;
  const effectiveAccuracy = locationAccuracy ?? localAccuracy;
  const effectiveStatus = locationStatus ?? localStatus;

  // Auto-center on user location when first acquired, if no station is pre-selected
  const hasAutoCenteredOnUserRef = useRef(false);
  useEffect(() => {
    if (effectiveUserLocation && !selectedStationCoords && !activeBookingSpot && !hasAutoCenteredOnUserRef.current) {
      hasAutoCenteredOnUserRef.current = true;
      setMapTarget({
        lat: effectiveUserLocation.lat,
        lng: effectiveUserLocation.lng,
        zoom: 14,
        animate: true,
        timestamp: Date.now(),
      });
    }
  }, [effectiveUserLocation, selectedStationCoords, activeBookingSpot]);

  // Automatically calculate road driving route from current location to target parking spot
  useEffect(() => {
    setDrivingRoute(null);
    if (!effectiveUserLocation || !targetSpot || !bayCoords) {
      setIsLoadingDrivingRoute(false);
      return;
    }

    let isMounted = true;
    setIsLoadingDrivingRoute(true);

    calculateDrivingRoute(
      {
        lat: effectiveUserLocation.lat,
        lng: effectiveUserLocation.lng,
        name: 'Current Location',
      },
      {
        ...bayCoords,
        name: targetSpot.name || `${targetSpot.parkingLabel}`,
        address: targetSpot.address,
      }
    )
      .then((res) => {
        if (!isMounted) return;
        setDrivingRoute(res);
      })
      .catch((err) => console.warn('[CommuterMap] Driving route error:', err))
      .finally(() => {
        if (isMounted) setIsLoadingDrivingRoute(false);
      });

    return () => {
      isMounted = false;
    };
  }, [
    effectiveUserLocation?.lat,
    effectiveUserLocation?.lng,
    targetSpot?.id,
    targetSpot?.lat,
    targetSpot?.lng,
    targetSpot?.latitude,
    targetSpot?.longitude,
  ]);

  const activeBounds = useMemo(() => {
    if (journeyTab === 'drive') return drivingRoute?.bounds;
    const leg = focusedLegIndex === null ? null : activeItinerary?.legs[focusedLegIndex];
    if (!leg?.geometry.length) return activeItinerary?.bounds;
    const bounds = L.latLngBounds(leg.geometry);
    return [ [bounds.getSouth(), bounds.getWest()], [bounds.getNorth(), bounds.getEast()] ] as [[number, number], [number, number]];
  }, [journeyTab, drivingRoute, activeItinerary, focusedLegIndex]);

  useEffect(() => {
    if (!targetSpot || !bayCoords) return;
    setMapTarget(activeBounds ? { bounds: activeBounds } : { ...bayCoords, zoom: 15 });
  }, [activeBounds, targetSpot?.id, bayCoords?.lat, bayCoords?.lng]);

  // react-router navigation
  const navigate = useNavigate();

  // ---- GTFS Rail Lines: full source data (read-only) ----
  const [allLines, setAllLines] = useState<GeoJsonCollection<RailLineFeature> | null>(null);
  const [visibleLines, setVisibleLines] = useState<Record<string, boolean>>({});
  const [gtfsLoading, setGtfsLoading] = useState(true);
  const [gtfsError, setGtfsError] = useState<string | null>(null);

  // ---- Load GTFS data, initialize allLines and visibleLines ----
  useEffect(() => {
    async function loadGtfsData() {
      try {
        const { lines } = await loadRailNetworkData();
        const linesData = lines as GeoJsonCollection<RailLineFeature>;
        if (linesData && Array.isArray(linesData.features)) {
          setAllLines(linesData);

          const uniqueRoutes = [
            ...new Set<string>(
              linesData.features
                .map((f: RailLineFeature) => f.properties?.route_name)
                .filter((name): name is string => Boolean(name)),
            ),
          ];
          const initVisible: Record<string, boolean> = {};
          uniqueRoutes.forEach((route) => {
            initVisible[route] = true;
          });
          setVisibleLines(initVisible);
        }

        setGtfsLoading(false);
      } catch (err: any) {
        setGtfsError(err.message);
        setGtfsLoading(false);
      }
    }
    loadGtfsData();
  }, []);

  const filteredLines: GeoJsonCollection<RailLineFeature> | null = useMemo(() => {
    if (!allLines || !Array.isArray(allLines.features)) return null;
    const filtered = allLines.features.filter(
      (feature) => visibleLines[feature.properties.route_name] === true
    );
    return { type: 'FeatureCollection', features: filtered };
  }, [allLines, visibleLines]);

  const lineColorsByRoute = useMemo(() => {
    const colors: Record<string, string> = {};
    allLines?.features?.forEach((feature) => {
      const name = feature?.properties?.route_name;
      const color = feature?.properties?.route_color;
      if (name && color && !colors[name]) {
        colors[name] = color;
      }
    });
    return colors;
  }, [allLines]);

  const routeNames = Object.keys(visibleLines);
  const totalLineCount = routeNames.length;
  const visibleLineCount = routeNames.filter((name) => visibleLines[name] !== false).length;
  const hiddenLineCount = totalLineCount - visibleLineCount;

  // Filter stations: only LRT, MRT, Monorail
  const transitStations = useMemo(() => (stationData as any).features.filter((f: any) => {
    const name = f.properties?.name || '';
    const network = f.properties?.network || '';
    const station = f.properties?.station || '';

    return (
      station === 'light_rail' ||
      station === 'monorail' ||
      network?.toLowerCase().includes('mrt') ||
      network?.toLowerCase().includes('lrt') ||
      name?.includes('MRT') ||
      name?.match(/^(AG|SP|KJ|KG|PY|MR|SA)\d/)
    );
  }), []);

  const stationFeatures = useMemo(() => {
    const deduped = new Map<string, any>();

    transitStations.forEach((feature: any) => {
      const rawName = String(feature.properties?.['name:en'] || feature.properties?.name || '');
      const cleanName = cleanStationName(rawName);
      const key = normalizeStationKey(cleanName);
      if (!key) return;

      if (!deduped.has(key)) {
        deduped.set(key, {
          ...feature,
          properties: {
            ...feature.properties,
            name: cleanName,
            'name:en': cleanName,
            allRefs: feature.properties?.ref ? [feature.properties.ref] : [],
            allNetworks: feature.properties?.network ? [feature.properties.network] : [],
          },
        });
      } else {
        const existing = deduped.get(key);
        if (feature.properties?.ref && !existing.properties.allRefs.includes(feature.properties.ref)) {
          existing.properties.allRefs.push(feature.properties.ref);
        }
        if (feature.properties?.network && !existing.properties.allNetworks.includes(feature.properties.network)) {
          existing.properties.allNetworks.push(feature.properties.network);
        }
        existing.properties.ref = existing.properties.allRefs.join(';');
        existing.properties.network = existing.properties.allNetworks.join('; ');
      }
    });

    return [...deduped.values()];
  }, [transitStations]);

  const selectedStationKey = normalizeStationKey(selectedStation || '');

  // Memoized popup LatLng to prevent Leaflet autoPan thrashing and flashing
  const popupPosition = useMemo<[number, number] | null>(() => {
    return activeStationPopup ? [activeStationPopup.lat, activeStationPopup.lng] : null;
  }, [activeStationPopup?.lat, activeStationPopup?.lng]);

  const selectedStationFeature = useMemo(() => {
    if (!selectedStationKey) return null;
    return stationFeatures.find((f: any) => getStationKeys(f).includes(selectedStationKey)) || null;
  }, [stationFeatures, selectedStationKey]);

  const resolvedStationCoords = useMemo(() => {
    const coords = selectedStationFeature?.geometry?.coordinates;
    if (coords && coords.length >= 2) {
      return { lat: coords[1], lng: coords[0] };
    }
    return selectedStationCoords;
  }, [selectedStationFeature, selectedStationCoords]);

  // Keep activeStationPopup in sync when selectedStation or selectedStationCoords changes (smooth delay for ripple animation)
  useEffect(() => {
    if (selectedStation && resolvedStationCoords) {
      if (dismissedStation === selectedStation) return;
      const feat = selectedStationFeature;
      const network = feat?.properties?.network || '';
      const code = feat ? getStationCode(feat) : (selectedStationId || '');

      if (activeStationPopup?.name === selectedStation) return;

      if (popupTimerRef.current) clearTimeout(popupTimerRef.current);
      popupTimerRef.current = setTimeout(() => {
        setActiveStationPopup({
          name: selectedStation,
          network,
          lat: resolvedStationCoords.lat,
          lng: resolvedStationCoords.lng,
          code,
        });
      }, 550);
    }
  }, [selectedStation, resolvedStationCoords, selectedStationId, selectedStationFeature, dismissedStation]);

  // Distribute spots with identical coordinates slightly (~18m) so every bay is visible and clickable
  const displaySpots = useMemo(() => {
    const coordCounts = new Map<string, number>();
    const coordIndices = new Map<string, number>();

    spots.forEach((spot) => {
      const key = `${spot.lat.toFixed(5)}:${spot.lng.toFixed(5)}`;
      coordCounts.set(key, (coordCounts.get(key) || 0) + 1);
    });

    return spots.map((spot) => {
      const key = `${spot.lat.toFixed(5)}:${spot.lng.toFixed(5)}`;
      const count = coordCounts.get(key) || 1;
      if (count <= 1) {
        return { ...spot, displayLat: spot.lat, displayLng: spot.lng, siblingCount: 1 };
      }

      const index = coordIndices.get(key) || 0;
      coordIndices.set(key, index + 1);

      const angle = (index / count) * 2 * Math.PI;
      const offsetMeters = 18;
      const latOffset = (offsetMeters / 111320) * Math.sin(angle);
      const lngOffset = (offsetMeters / (111320 * Math.cos((spot.lat * Math.PI) / 180))) * Math.cos(angle);

      return {
        ...spot,
        displayLat: spot.lat + latOffset,
        displayLng: spot.lng + lngOffset,
        siblingCount: count,
      };
    });
  }, [spots]);

  // Connecting routes specifically for the currently selected spot (used only on demand in Bus Routes filter)
  const selectedSpotConnectingRoutes = useMemo(() => {
    if (!selectedSpot) return [];
    return findConnectingBusRoutes(
      { lat: selectedSpot.lat, lng: selectedSpot.lng },
      selectedStationCoords,
      selectedStation,
      800,
      800,
    );
  }, [selectedSpot, selectedStationCoords, selectedStation]);

  // Rapid Bus KL routes directly serving the currently selected station
  const stationServingRoutes = useMemo(() => {
    if (!selectedStationCoords) return [];
    return findRoutesServingStation(selectedStationCoords, selectedStation);
  }, [selectedStationCoords, selectedStation]);

  const visibleStationServingRoutes = useMemo(() => {
    if (trimmedBusSearch || !selectedStationCoords) return [];
    return stationServingRoutes.slice(0, 8);
  }, [trimmedBusSearch, selectedStationCoords, stationServingRoutes]);

  const stationServingRouteIdSet = useMemo(
    () => new Set(visibleStationServingRoutes.map((r) => r.routeId)),
    [visibleStationServingRoutes],
  );

  const remainingBusRoutes = useMemo(() => {
    if (trimmedBusSearch || stationServingRouteIdSet.size === 0) return filteredBusRoutes;
    return filteredBusRoutes.filter((r) => !stationServingRouteIdSet.has(r.routeId));
  }, [filteredBusRoutes, stationServingRouteIdSet, trimmedBusSearch]);

  // Nearest bus stop on the active bus route to the currently selected parking spot
  const nearestStopToActiveSpot = useMemo(() => {
    if (!selectedSpot || !activeRouteDetails?.stops || activeRouteDetails.stops.length === 0) return null;
    let minDistance = Infinity;
    let closestStop: typeof activeRouteDetails.stops[0] | null = null;
    for (const stop of activeRouteDetails.stops) {
      const d = distanceMetersBetween(selectedSpot.lat, selectedSpot.lng, stop.lat, stop.lon);
      if (d < minDistance) {
        minDistance = d;
        closestStop = stop;
      }
    }
    if (!closestStop || minDistance > 1200) return null;
    return { stop: closestStop, distanceMeters: Math.round(minDistance) };
  }, [selectedSpot, activeRouteDetails]);

  // Unique clean station names for the search list
  const stationNames: string[] = useMemo(() => {
    const names = stationFeatures
      .map((f: any) => cleanStationName(String(f.properties?.name || f.properties?.['name:en'] || '')))
      .filter((n: string) => n.length > 0);
    return [...new Set<string>(names)].sort();
  }, [stationFeatures]);

  // Distances from effective user location to stations
  const stationDistances = useMemo(() => {
    if (!effectiveUserLocation) return new Map<string, number>();

    const distances = new Map<string, number>();
    stationFeatures.forEach((feature: any) => {
      const coords = feature.geometry?.coordinates;
      const rawName = feature.properties?.name || feature.properties?.['name:en'] || '';
      const clean = cleanStationName(rawName);
      if (coords && coords.length >= 2 && rawName) {
        const dist = distanceBetweenKm(effectiveUserLocation, { lat: coords[1], lng: coords[0] });
        distances.set(rawName, dist);
        distances.set(clean, dist);
        const norm = normalizeStationKey(rawName);
        if (norm) distances.set(norm, dist);
      }
    });

    return distances;
  }, [effectiveUserLocation, stationFeatures]);

  // Nearest stations for quick selection
  const nearestStations = useMemo(() => {
    if (!effectiveUserLocation) return [];
    return stationNames
      .map((name) => {
        const dist = stationDistances.get(name) ?? stationDistances.get(normalizeStationKey(name));
        return { name, distance: dist ?? Infinity };
      })
      .filter((s) => s.distance !== Infinity)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 3);
  }, [effectiveUserLocation, stationNames, stationDistances]);

  // Line colours + codes per station, so a list row can carry the same ring the
  // marker uses on the map instead of a generic train glyph.
  const stationMeta = useMemo(() => {
    const meta = new Map<string, { lines: string[]; ring: string; code: string }>();
    stationFeatures.forEach((feature: any) => {
      const rawName = String(feature?.properties?.name || '');
      if (!rawName) return;
      const lines = getStationLines(feature);
      const entry = { lines, ring: getRingBackground(lines), code: getStationCode(feature) };
      [rawName, cleanStationName(rawName)].forEach((key) => {
        if (!key) return;
        if (!meta.has(key)) meta.set(key, entry);
        const normalized = normalizeStationKey(key);
        if (normalized && !meta.has(normalized)) meta.set(normalized, entry);
      });
    });
    return meta;
  }, [stationFeatures]);

  const metaForStation = (name: string) =>
    stationMeta.get(name) ?? stationMeta.get(normalizeStationKey(name));

  const stationQuery = stationFilter.trim().toLowerCase();
  const stationQueryCompact = stationFilter.trim().toLowerCase().replace(/[\s\-_,./\\#+]+/g, '');

  // "Nearest to you" only earns its space when it is not duplicating the list.
  const showNearest = Boolean(effectiveUserLocation) && nearestStations.length > 0 && !stationQuery;

  const matchingStations = useMemo(() => {
    if (!stationQuery) return stationNames;
    return stationNames.filter((name) => {
      const lower = name.toLowerCase();
      if (lower.includes(stationQuery)) return true;
      if (stationQueryCompact.length >= 2) {
        const compact = lower.replace(/[\s\-_,./\\#+]+/g, '');
        if (compact.includes(stationQueryCompact)) return true;
      }
      return false;
    });
  }, [stationNames, stationQuery, stationQueryCompact]);

  const nearestKeys = useMemo(
    () => new Set(nearestStations.map((station) => normalizeStationKey(station.name))),
    [nearestStations],
  );

  // stationNames is already sorted A→Z, which is how people scan a long list.
  const listStations = useMemo(
    () =>
      showNearest
        ? matchingStations.filter((name) => !nearestKeys.has(normalizeStationKey(name)))
        : matchingStations,
    [matchingStations, showNearest, nearestKeys],
  );

  // Zoomed-out station clusters (for zoom <= 11)
  const stationClusters = useMemo(() => {
    if (currentZoom >= 12) return null;
    const gridSize = currentZoom === 11 ? 0.038 : 0.075;
    const grid = new Map<string, { count: number; latSum: number; lngSum: number }>();

    stationFeatures.forEach((feat: any) => {
      const coords = feat.geometry?.coordinates;
      if (!coords || coords.length < 2) return;
      const lat = coords[1];
      const lng = coords[0];
      const key = `${Math.floor(lat / gridSize)}:${Math.floor(lng / gridSize)}`;
      if (!grid.has(key)) {
        grid.set(key, { count: 0, latSum: 0, lngSum: 0 });
      }
      const cell = grid.get(key)!;
      cell.count += 1;
      cell.latSum += lat;
      cell.lngSum += lng;
    });

    return Array.from(grid.values()).map((cell, idx) => ({
      id: `cluster-${idx}`,
      count: cell.count,
      lat: cell.latSum / cell.count,
      lng: cell.lngSum / cell.count,
    }));
  }, [stationFeatures, currentZoom]);

  // Station marker click: Keep station 100% stationary in place, trigger ripple pulse, and open details popup
  const handleStationMarkerClick = (feature: any, e?: any) => {
    if (e?.originalEvent) {
      e.originalEvent.stopPropagation();
    }
    const coords = feature.geometry.coordinates;
    const rawName = feature.properties?.name || feature.properties?.['name:en'] || 'Unknown Station';
    const cleanName = cleanStationName(rawName);
    const network = feature.properties?.network || '';
    const code = getStationCode(feature);
    if (!coords || coords.length < 2) return;

    // 1. Immediately select station and trigger line-color ripple animation in place (no map pan/shift)
    onStationSelect(cleanName, coords[1], coords[0], code);
    setDismissedStation(null);
    setOpenPanel(null);

    // 2. Reveal Station Info Card smoothly once the 500-600ms ripple pulse completes
    if (popupTimerRef.current) clearTimeout(popupTimerRef.current);
    popupTimerRef.current = setTimeout(() => {
      setActiveStationPopup({
        name: cleanName,
        network,
        lat: coords[1],
        lng: coords[0],
        code,
      });
    }, 550);
  };

  // Selecting station from dropdown search list: Pan/fly to station with zoom 15
  const handleListStationClick = (name: string) => {
    const normalizedTarget = normalizeStationKey(name);
    const feature = stationFeatures.find((f: any) => getStationKeys(f).includes(normalizedTarget));
    if (feature) {
      const coords = feature.geometry.coordinates;
      const net = feature.properties?.network || '';
      const code = getStationCode(feature);
      if (!coords || coords.length < 2) return;
      onStationSelect(name, coords[1], coords[0]);
      setActiveStationPopup({
        name,
        network: net,
        lat: coords[1],
        lng: coords[0],
        code,
      });
      setOpenPanel(null);
      // Start the next open on the nearest list, not on a stale query.
      setStationFilter('');
      setMapTarget({
        lat: coords[1],
        lng: coords[0],
        zoom: 15,
        animate: true,
        timestamp: Date.now(),
      });
    }
  };

  const handleLocateUser = () => {
    if (effectiveUserLocation) {
      setMapTarget({
        lat: effectiveUserLocation.lat,
        lng: effectiveUserLocation.lng,
        zoom: 15,
        animate: true,
        timestamp: Date.now(),
      });
    } else {
      onRequestLocation?.();
      if (effectiveStatus === 'denied') {
        void showAlert({
          title: 'Location Permission Denied',
          message: 'Please allow location permissions in your browser or device settings to view your current location on the map.',
          variant: 'warning',
        });
      }
    }
  };

  const handleSelectClosestStation = () => {
    if (!effectiveUserLocation || stationFeatures.length === 0) return;

    let closestFeature: any = null;
    let minDistance = Infinity;

    stationFeatures.forEach((feature: any) => {
      const coords = feature.geometry?.coordinates;
      if (coords && coords.length >= 2) {
        const dist = distanceBetweenKm(effectiveUserLocation, { lat: coords[1], lng: coords[0] });
        if (dist < minDistance) {
          minDistance = dist;
          closestFeature = feature;
        }
      }
    });

    if (closestFeature) {
      const coords = closestFeature.geometry.coordinates;
      const rawName = closestFeature.properties?.name || closestFeature.properties?.['name:en'] || 'Station';
      const cleanName = cleanStationName(rawName);
      const net = closestFeature.properties?.network || '';
      const code = getStationCode(closestFeature);
      setActiveStationPopup({
        name: cleanName,
        network: net,
        lat: coords[1],
        lng: coords[0],
        code,
      });
      setMapTarget({
        lat: coords[1],
        lng: coords[0],
        zoom: 15,
        animate: true,
        timestamp: Date.now(),
      });
      onStationSelect(cleanName, coords[1], coords[0]);
    }
  };

  const handleLineToggle = (routeName: string) => {
    setVisibleLines((prev) => ({
      ...prev,
      [routeName]: !prev[routeName],
    }));
  };

  const handleToggleAllLines = (showAll: boolean) => {
    setVisibleLines((prev) => {
      const next: Record<string, boolean> = {};
      Object.keys(prev).forEach((routeName) => {
        next[routeName] = showAll;
      });
      return next;
    });
  };

  // Show parking spots whenever a station is selected
  const shouldShowParking = Boolean(selectedStation && selectedStationCoords);

  useEffect(() => {
    if (!openPanel) return;

    const closeOpenPanel = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-map-control]')) return;
      setOpenPanel(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenPanel(null);
    };

    document.addEventListener('pointerdown', closeOpenPanel);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOpenPanel);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [openPanel]);

  return (
    <div className={`commuter-map relative w-full h-full min-h-[400px] overflow-hidden ${targetSpot ? 'journey-map' : ''}` }>
      {targetSpot && (
        <section className="journey-panel" aria-label="Journey directions">
          <div className="journey-sheet-handle" aria-hidden="true" />
          <div className="journey-panel__heading">
            <button type="button" onClick={onExitNavigation} className="journey-back">← Nearby parking</button>
            <h2>{targetSpot.name}</h2>
            <p>Bay {targetSpot.parkingLabel}</p>
          </div>
          <div className="journey-stage-tabs" role="group" aria-label="Journey stage">
            <button type="button" aria-pressed={journeyTab === 'drive'} onClick={() => { setJourneyTab('drive'); setFocusedLegIndex(null); setShowDirections(false); }}>
              <Car size={18} /> <span>1 · To parking</span>
            </button>
            <button type="button" aria-pressed={journeyTab === 'transit'} onClick={() => { setJourneyTab('transit'); setFocusedLegIndex(null); setShowDirections(false); }}>
              <Train size={18} /> <span>2 · To station</span>
            </button>
          </div>
          <div className="journey-panel__body" aria-live="polite">
            {!bayCoords ? <p>Location unavailable for this bay. View bay details for its address.</p> :
              journeyTab === 'drive' ? (
                <>
                  <p className="journey-endpoints">Current location → Parking bay</p>
                  {isLoadingDrivingRoute ? <p>Finding driving directions…</p> : drivingRoute ? (
                    <>
                      <div className="journey-summary">
                        <strong className="journey-duration">{drivingRoute.durationText}</strong>
                        <p>{drivingRoute.distanceText} · Drive</p>
                      </div>
                      <div className="journey-links">
                        <a href={drivingRoute.wazeUrl} target="_blank" rel="noreferrer">Waze <ExternalLink size={14} /></a>
                        <a href={drivingRoute.googleMapsUrl} target="_blank" rel="noreferrer">Google Maps <ExternalLink size={14} /></a>
                      </div>
                      <button type="button" className="journey-text-button" aria-expanded={showDirections} onClick={() => setShowDirections(!showDirections)}>Turn-by-turn directions <ChevronDown size={16} /></button>
                      {showDirections && <ol className="journey-instructions">{drivingRoute.steps.map((step, index) => <li key={index}>{step.instruction}</li>)}</ol>}
                    </>
                  ) : <p>{effectiveUserLocation ? 'Driving directions are unavailable. Try selecting this bay again.' : 'Enable your location to see driving directions.'}</p>}
                  {!effectiveUserLocation && <button type="button" className="journey-text-button" onClick={handleLocateUser}>Enable location</button>}
                  <button type="button" className="journey-primary" onClick={() => { setJourneyTab('transit'); setFocusedLegIndex(null); setShowDirections(false); }}>Next · Parking to station <ChevronDown size={16} /></button>
                </>
              ) : (
                <>
                  <p className="journey-endpoints">Parking bay → {activeItinerary?.targetStationName || selectedStation || 'Station'}</p>
                  {isLoadingLinearPlan ? <p>Finding walking and bus routes…</p> : activeItinerary ? (
                    <>
                      <div className="journey-summary">
                        <strong className="journey-duration">{activeItinerary.totalDurationMinutes} min</strong>
                        <p>{activeItinerary.type === 'transit_feeder' ? 'Walk + bus' : 'Walk'} · {Math.round(activeItinerary.totalWalkDistanceMeters)} m walking</p>
                      </div>
                      {linearPlan && linearPlan.allItineraries.length > 1 && <label className="journey-route-select">Route
                        <select value={activeItinerary.id} onChange={(event) => { setActiveItineraryId(event.target.value); setFocusedLegIndex(null); setShowDirections(false); }}>
                          {linearPlan.allItineraries.map(it => <option key={it.id} value={it.id}>{it.title} · {it.totalDurationMinutes} min</option>)}
                        </select>
                      </label>}
                      <div className="journey-legs">{activeItinerary.legs.map((leg, index) => (
                        <button type="button" key={index} aria-pressed={focusedLegIndex === index} onClick={() => { setFocusedLegIndex(index); setShowDirections(false); }}>
                          {leg.mode === 'BUS' ? <Bus size={18} /> : <Footprints size={18} />}
                          <span><strong>{leg.title}</strong><small>{leg.durationMinutes} min · {leg.transitDetails ? leg.transitDetails.routeShortName : Math.round(leg.distanceMeters) + ' m'}</small></span>
                        </button>
                      ))}</div>
                      {focusedLegIndex !== null && activeItinerary.legs[focusedLegIndex] && (
                        <div className="journey-leg-detail">
                          <p>{activeItinerary.legs[focusedLegIndex].summary}</p>
                          <button type="button" className="journey-text-button" onClick={() => setFocusedLegIndex(null)}>Show complete route</button>
                        </div>
                      )}
                    </>
                  ) : <p>Station directions are currently unavailable.</p>}
                </>
              )}
          </div>
          <button type="button" className="journey-details-button" onClick={() => onOpenBayDetails(targetSpot)}>View bay & available dates</button>
        </section>
      )}
      <div className="journey-map-canvas relative h-full min-w-0 min-h-0">
      <MapContainer
        center={klCenter}
        zoom={12}
        style={{ height: '100%', width: '100%' }}
        zoomControl={false}
      >
        {/* CARTO basemap — light/dark variant tracks the app appearance */}
        <TileLayer
          key={basemapStyle}
          url={
            import.meta.env.VITE_CARTO_API_KEY
              ? `https://{s}.basemaps.cartocdn.com/${basemapStyle}/{z}/{x}/{y}{r}.png?key=${import.meta.env.VITE_CARTO_API_KEY}`
              : `https://{s}.basemaps.cartocdn.com/${basemapStyle}/{z}/{x}/{y}{r}.png`
          }
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/">CARTO</a>'
        />

        {/* Custom panes */}
        <RailPane />
        <StationPane />
        <UserLocationPane />
        <LiveVehiclePane />

        {/* Map View Controller for smooth animated centering */}
        <MapViewController target={mapTarget} />

        {/* Zoom listener for clustering */}
        <MapZoomListener onZoom={setCurrentZoom} />

        {/* Station Search Radius Circle on the Map */}
        {!targetSpot && resolvedStationCoords && (
          <Circle
            center={[resolvedStationCoords.lat, resolvedStationCoords.lng]}
            radius={distanceRadius}
            pathOptions={{
              color: '#14B8A6',
              fillColor: '#14B8A6',
              fillOpacity: 0.06,
              weight: 1.8,
              dashArray: '6 6',
              interactive: false,
            }}
          />
        )}

        {/* ---- GTFS Rail Lines (GeoJSON LineStrings) ---- */}
        {filteredLines && (
          <GeoJSON
            key={JSON.stringify(visibleLines) + Boolean(targetSpot || effectiveBusRoute)}
            data={filteredLines}
            pane="railPane"
            style={(feature) => ({
              color: feature?.properties?.route_color || '#3388ff',
              weight: targetSpot || effectiveBusRoute ? 2 : 3,
              opacity: targetSpot || effectiveBusRoute ? 0.16 : 0.65,
              interactive: false,
            })}
          />
        )}

        <ZoomControl position="bottomright" />

        {/* ---- Driving Road Route from Current Location to Parking Bay ---- */}
        {targetSpot && drivingRoute && journeyTab === 'drive' && (
          <>
            <Polyline
              positions={drivingRoute.geometry}
              pathOptions={{
                color: '#ffffff',
                weight: 8,
                opacity: 0.95,
                lineCap: 'round',
                lineJoin: 'round',
                interactive: false,
              }}
            />
            <Polyline
              positions={drivingRoute.geometry}
              pathOptions={{
                color: '#2563EB',
                weight: 5.5,
                opacity: 0.95,
                lineCap: 'round',
                lineJoin: 'round',
                interactive: false,
              }}
            />
          </>
        )}

        {targetSpot && journeyTab === 'transit' && activeItinerary && (
          <>
            {/* Draw each leg of the journey */}
            {activeItinerary.legs.map((leg, lIdx) => {
              const isThisLegFocused = focusedLegIndex === lIdx;
              const opacity = focusedLegIndex === null || isThisLegFocused ? 0.95 : 0.26;
              if (leg.mode === 'WALK') {
                return (
                  <Polyline
                    key={`linear-leg-walk-${lIdx}`}
                    positions={leg.geometry}
                    pathOptions={{
                      color: isThisLegFocused ? '#007AFF' : '#2563EB',
                      weight: isThisLegFocused ? 6 : 4.5,
                      opacity,
                      dashArray: '6 8',
                      lineCap: 'round',
                      interactive: false,
                    }}
                  />
                );
              } else if (leg.mode === 'BUS') {
                return (
                  <React.Fragment key={`linear-leg-bus-${lIdx}`}>
                    {/* Casing */}
                    <Polyline
                      positions={leg.geometry}
                      pathOptions={{
                        color: '#ffffff',
                        weight: 8,
                        opacity,
                        lineCap: 'round',
                        interactive: false,
                        lineJoin: 'round',
                      }}
                    />
                    {/* Route line */}
                    <Polyline
                      positions={leg.geometry}
                      pathOptions={{
                        color: leg.transitDetails?.routeColor || '#008716',
                        weight: isThisLegFocused ? 6.5 : 5,
                        opacity,
                        lineCap: 'round',
                      interactive: false,
                        lineJoin: 'round',
                      }}
                  />

                    {[leg.fromCoords, leg.toCoords].map((stop, index) => (
                      <CircleMarker key={index} center={[stop.lat, stop.lng]} radius={4}
                        pathOptions={{ color: leg.transitDetails?.routeColor || '#008716', weight: 2, opacity, fillColor: '#fff', fillOpacity: opacity, interactive: false }} />
                    ))}
                  </React.Fragment>
                );
              }
              return null;
            })}

            {/* Target Station Entrance Marker */}
            {activeItinerary.legs.length > 0 && (
              <Marker
                position={[
                  activeItinerary.legs[activeItinerary.legs.length - 1].toCoords.lat,
                  activeItinerary.legs[activeItinerary.legs.length - 1].toCoords.lng,
                ]}
                title={activeItinerary.targetStationName}
                alt={activeItinerary.targetStationName}
                interactive={false}
                icon={stationEntranceIcon}
                zIndexOffset={650}
              />
            )}
          </>
        )}

        {/* ---- Render User Current Location Marker & Accuracy Circle ---- */}
        {effectiveUserLocation && (!targetSpot || journeyTab === 'drive') && (
          <>
            {effectiveAccuracy && effectiveAccuracy > 0 && effectiveAccuracy <= 2000 && (
              <Circle
                center={[effectiveUserLocation.lat, effectiveUserLocation.lng]}
                radius={effectiveAccuracy}
                pathOptions={{
                  color: '#007AFF',
                  fillColor: '#007AFF',
                  fillOpacity: 0.1,
                  weight: 1.5,
                  opacity: 0.35,
                  interactive: false,
                }}
              />
            )}
            <Marker
              position={[effectiveUserLocation.lat, effectiveUserLocation.lng]}
              interactive={!targetSpot}
              icon={userLocationIcon}
              pane="userLocationPane"
              zIndexOffset={1000}
            >
              <Popup autoPan={false}>
                <div className="text-xs min-w-[160px] py-1">
                  <div className="flex items-center gap-1.5 font-bold text-slate-800 dark:text-white">
                    <span className="w-2.5 h-2.5 rounded-full bg-[#007AFF] shadow-xs" />
                    <span>Your Current Location</span>
                  </div>
                  <p className="text-slate-500 dark:text-[#a1a1aa] text-[11px] mt-1">
                    {effectiveAccuracy
                      ? `Accurate to ~${Math.round(effectiveAccuracy)} m`
                      : 'GPS position active'}
                  </p>
                  <div className="mt-1 text-[10px] text-slate-400 dark:text-[#71717a] font-mono">
                    {effectiveUserLocation.lat.toFixed(5)}, {effectiveUserLocation.lng.toFixed(5)}
                  </div>
                  {stationFeatures.length > 0 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSelectClosestStation();
                      }}
                      className="mt-2.5 w-full flex items-center justify-center gap-1.5 bg-[#007AFF] hover:bg-[#0066D6] text-white text-[11px] font-semibold py-1.5 px-2.5 rounded-lg transition-colors shadow-xs"
                    >
                      <Train className="w-3.5 h-3.5" />
                      <span>Select Nearest Station</span>
                    </button>
                  )}
                </div>
              </Popup>
            </Marker>
          </>
        )}

        {/* ---- Render Zoomed-Out Cluster Markers (at zoom <= 11) ---- */}
        {!targetSpot && stationClusters &&
          stationClusters.map((cluster) => (
            <Marker
              key={cluster.id}
              position={[cluster.lat, cluster.lng]}
              pane="stationPane"
              icon={createClusterIcon(cluster.count)}
              eventHandlers={{
                click: (e) => {
                  e.originalEvent?.stopPropagation();
                  setMapTarget({
                    lat: cluster.lat,
                    lng: cluster.lng,
                    zoom: 13,
                    animate: true,
                    timestamp: Date.now(),
                  });
                },
              }}
            />
          ))}

        {/* ---- Render Transit Station Markers (at zoom >= 12, or always for selected station) ---- */}
        {!targetSpot && stationFeatures.map((feature: any, idx: number) => {
          const coords = feature.geometry.coordinates;
          const rawName = feature.properties?.name || feature.properties?.['name:en'] || '';
          const cleanName = cleanStationName(rawName);
          const stationKeys = getStationKeys(feature);
          const isSelected = stationKeys.includes(selectedStationKey);
          const isSearchOrigin = isSelected && Boolean(selectedStationCoords);

          // If zoomed out, only show the selected / active origin station individually
          if (currentZoom < 12 && !isSelected) return null;
          if (!coords || coords.length < 2) return null;

          const lines = getStationLines(feature);
          const isInterchange = lines.length >= 2 || ['Masjid Jamek', 'Pasar Seni', 'KL Sentral', 'Titiwangsa', 'Chan Sow Lin', 'Tun Razak Exchange', 'Maluri', 'Hang Tuah', 'Ampang Park', 'Sungai Besi', 'Bandar Utama', 'Kwasa Damansara', 'Bukit Bintang'].some((h) => cleanName.includes(h));

          const icon = createStationMarkerIcon({
            rawName,
            lines,
            isInterchange,
            isSelected,
            isSearchOrigin,
          });

          return (
            <Marker
              key={`station-${cleanName}`}
              position={[coords[1], coords[0]]}
              pane="stationPane"
              icon={icon}
              zIndexOffset={isSelected ? 1000 : isInterchange ? 600 : 400}
              eventHandlers={{
                click: (e) => {
                  e.originalEvent?.stopPropagation();
                  handleStationMarkerClick(feature, e);
                },
              }}
            />
          );
        })}

        {/* ---- Render Selected Rapid Bus KL Route Geometry & Bus Stops (From static GTFS) ---- */}
        {!targetSpot && activeRouteDetails && activeRouteDetails.coordinates && activeRouteDetails.coordinates.length > 0 && (
          <>
            {/* White casing outline for high contrast on map */}
            <Polyline
              key={`bus-route-casing-${activeRouteDetails.routeId}`}
              positions={activeRouteDetails.coordinates}
              pathOptions={{
                color: '#ffffff',
                weight: 7,
                opacity: 0.95,
                lineCap: 'round',
                lineJoin: 'round',
                interactive: false,
              }}
            />
            {/* Main colored bus route road line */}
            <Polyline
              key={`bus-route-line-${activeRouteDetails.routeId}`}
              positions={activeRouteDetails.coordinates}
              pathOptions={{
                color: activeRouteDetails.color || '#008716',
                weight: 4.5,
                opacity: 0.95,
                lineCap: 'round',
                lineJoin: 'round',
              }}
            >
              <Popup autoPan={false}>
                <div className="text-xs p-1">
                  <div className="flex items-center gap-1.5 font-bold text-slate-800">
                    <span
                      className="w-2.5 h-2.5 rounded-full"
                      style={{ backgroundColor: activeRouteDetails.color || '#008716' }}
                    />
                    <span>Rapid KL Route {activeRouteDetails.shortName}</span>
                  </div>
                  <div className="text-slate-600 text-[11px] mt-0.5">
                    {activeRouteDetails.longName}
                  </div>
                  <div className="text-[10px] text-emerald-700 font-semibold mt-1">
                    {activeRouteDetails.stops?.length || 0} stops along route
                  </div>
                </div>
              </Popup>
            </Polyline>

            {/* Bus stops along this selected route */}
            {activeRouteDetails.stops &&
              activeRouteDetails.stops.map((stop, sIdx) => (
                <Marker
                  key={`bus-stop-${stop.stopId || sIdx}`}
                  position={[stop.lat, stop.lon]}
                  icon={createBusStopIcon(stop.stopName, activeRouteDetails.color || '#008716')}
                  zIndexOffset={410}
                >
                  <Popup autoPan={false}>
                    <div className="text-xs min-w-[170px] py-1">
                      <div className="flex items-center gap-1.5 font-bold text-slate-800">
                        <span
                          className="w-2.5 h-2.5 rounded-full"
                          style={{ backgroundColor: activeRouteDetails.color || '#008716' }}
                        />
                        <span className="truncate">{stop.stopName}</span>
                      </div>
                      <div className="text-[10px] text-slate-400 mt-0.5 font-mono">
                        Stop ID: {stop.stopId}
                      </div>
                      <div className="text-[10px] text-emerald-700 font-medium mt-1 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-100 flex items-center justify-between">
                        <span>Rapid KL Route</span>
                        <strong className="font-mono">{activeRouteDetails.shortName}</strong>
                      </div>
                    </div>
                  </Popup>
                </Marker>
              ))}

            {/* Walking connector from selected parking spot to nearest bus stop on this route */}
            {selectedSpot && nearestStopToActiveSpot && (
              <Polyline
                positions={[
                  [selectedSpot.lat, selectedSpot.lng],
                  [nearestStopToActiveSpot.stop.lat, nearestStopToActiveSpot.stop.lon],
                ]}
                pathOptions={{
                  color: '#059669',
                  weight: 3,
                  opacity: 0.9,
                  dashArray: '4 6',
                  interactive: false,
                }}
              />
            )}
          </>
        )}

        {/* ---- Render Live Moving Transit Buses (GTFS-Realtime - Filtered by Route) ---- */}
        {!targetSpot && showLiveBuses &&
          displayVehicles.map((feature, fIdx) => {
            const coords = feature.geometry?.coordinates;
            const props = feature.properties;
            if (!coords || coords.length < 2) return null;
            const lat = coords[1];
            const lng = coords[0];
            const bearing = props.bearing || 0;
            const routeId = props.routeId || '';
            const speed = props.speedKmh != null ? Math.round(props.speedKmh) : null;
            const icon = createLiveBusIcon(bearing, routeId);

            return (
              <Marker
                key={`bus-${props.vehicleId || props.id || fIdx}`}
                position={[lat, lng]}
                pane="liveVehiclePane"
                icon={icon}
                zIndexOffset={effectiveBusRoute ? 450 : 380}
              >
                <Popup autoPan={false}>
                  <div className="text-xs min-w-[180px] py-1">
                    <div className="flex items-center gap-1.5 font-bold text-slate-800 text-sm">
                      <Bus className="w-4 h-4 text-emerald-600 shrink-0" />
                      <span>MRT Feeder {routeId || props.vehicleId}</span>
                      {effectiveBusRoute && (
                        <span className="text-[9px] bg-emerald-100 text-emerald-800 font-mono font-bold px-1.5 py-0.2 rounded ml-auto">
                          Isolated
                        </span>
                      )}
                    </div>
                    <div className="mt-2 space-y-1 text-[11px] text-slate-600">
                      <div className="flex items-center justify-between">
                        <span className="text-slate-400">Plate:</span>
                        <strong className="font-mono text-slate-800 bg-slate-100 px-1.5 py-0.2 rounded border border-slate-200">
                          {props.licensePlate || props.vehicleId}
                        </strong>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-slate-400">Speed:</span>
                        <strong className="text-slate-800">
                          {speed != null ? `${speed} km/h` : 'N/A'}{' '}
                          <span className={`text-[10px] font-medium ml-1 ${speed && speed > 5 ? 'text-emerald-600' : 'text-slate-400'}`}>
                            ({speed && speed > 5 ? 'Moving' : 'Idle'})
                          </span>
                        </strong>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-slate-400">Heading:</span>
                        <span className="font-mono text-slate-700">{Math.round(bearing)}°</span>
                      </div>
                      {effectiveUserLocation && (
                        <div className="pt-1.5 border-t border-slate-100 flex items-center justify-between text-blue-600 font-medium">
                          <span>From you:</span>
                          <strong>{(distanceBetweenKm(effectiveUserLocation, { lat, lng })).toFixed(1)} km</strong>
                        </div>
                      )}
                      {routeId && (
                        <button
                          type="button"
                          onClick={() => handleSelectRoute(effectiveBusRoute === routeId ? null : routeId)}
                          className="w-full mt-2 py-1 px-2 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 font-semibold text-[11px] transition-colors border border-emerald-200 text-center"
                        >
                          {effectiveBusRoute === routeId ? '✕ Clear Route Filter' : `Isolate Route ${routeId} on Map`}
                        </button>
                      )}
                    </div>
                  </div>
                </Popup>
              </Marker>
            );
          })}

        {/* Active Station Details Popup: Compact Apple-HIG Popover */}
        {!targetSpot && !openPanel && activeStationPopup && popupPosition && (
          <Popup
            position={popupPosition}
            offset={[0, -14]}
            autoPan={false}
            closeOnClick={false}
            autoClose={false}
            closeButton={false}
          >
            <div className="w-[196px] sm:w-[208px] text-[11px] leading-snug select-none">
              <div className="flex items-center gap-1 font-bold text-slate-900 dark:text-white text-[12px]">
                <Train className="w-3.5 h-3.5 text-blue-500 shrink-0" />
                <span className="truncate">{activeStationPopup.name}</span>
                {activeStationPopup.code && (
                  <span className="font-mono text-[9.5px] font-bold bg-slate-100 dark:bg-white/10 text-slate-700 dark:text-white px-1 py-0.2 rounded border border-slate-200 dark:border-white/15 shrink-0">
                    {activeStationPopup.code}
                  </span>
                )}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setDismissedStation(activeStationPopup.name);
                    setActiveStationPopup(null);
                  }}
                  className="ml-auto w-4 h-4 flex items-center justify-center text-slate-400 dark:text-[#a1a1aa] hover:text-slate-700 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/10 rounded transition-colors shrink-0"
                  aria-label="Close station popup"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
              <div className="text-slate-500 dark:text-[#a1a1aa] text-[10px] mt-0.5 truncate">
                {(activeStationPopup.network || 'Transit Station').replace(/;/g, ' · ')}
              </div>
              <div className="mt-1.5 pt-1 border-t border-slate-100 dark:border-white/10 flex items-center justify-between gap-1.5 text-[10px]">
                <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                  {spots.length} {spots.length === 1 ? '' : 's'} in range
                </span>
                <span className="text-[9.5px] text-slate-400 dark:text-[#71717a]">
                  ≤ {distanceRadius < 1000 ? `${distanceRadius}m` : `${distanceRadius / 1000}km`}
                </span>
              </div>

              {/* Action Button: Navigate / View Nearby Parking Bays */}
              {spots.length > 0 ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (spots[0]) onSpotClick(spots[0]);
                  }}
                  className="mt-1.5 w-full flex items-center justify-center gap-1 bg-[#0071E3] hover:bg-[#0077ED] text-white text-[10px] font-semibold py-1 px-2 rounded-md transition-colors shadow-2xs"
                >
                  <Car className="w-3 h-3 text-emerald-300 shrink-0" />
                  <span className="truncate">View Parking Bays ({spots.length})</span>
                </button>
              ) : (
                <div className="mt-1.5 w-full py-1 px-1.5 bg-slate-50 dark:bg-white/5 border border-slate-100 dark:border-white/10 rounded-md text-center text-[9.5px] text-slate-500 dark:text-[#a1a1aa] flex items-center justify-center gap-1">
                  <Car className="w-2.5 h-2.5 text-slate-400 dark:text-[#71717a] shrink-0" />
                  <span className="truncate">No private bays in radius</span>
                </div>
              )}
            </div>
          </Popup>
        )}

        {targetSpot && bayCoords && (
          <Marker position={[bayCoords.lat, bayCoords.lng]} icon={selectedParkingIcon}
            title={targetSpot.name} alt={targetSpot.name} interactive={false} zIndexOffset={800} />
        )}

        {!targetSpot && activeBookingSpot && reservedCoords && (
          <Marker position={[reservedCoords.lat, reservedCoords.lng]} icon={selectedParkingIcon}
            title={`Reserved bay · ${activeBookingSpot.name}`} alt="Reserved parking bay"
            eventHandlers={{ click: () => onSpotClick(activeBookingSpot) }} />
        )}

        {!targetSpot && shouldShowParking && displaySpots.filter((spot) =>
          !activeBookingSpot || spot.id !== activeBookingSpot.id
        ).map((spot) => (
          <Marker key={spot.id} position={[spot.displayLat, spot.displayLng]} icon={parkingIcon}
            title={spot.name} alt={`Parking bay ${spot.parkingLabel}`}
            eventHandlers={{ click: () => onSpotClick(spot) }} />
        ))}

        {/* Public Drive-In Parking Lots (Approved & Pinned) */}
        {!targetSpot && publicLots?.map((lot) => {
          const isSelected = selectedPublicLot?.publicParkingLotId === lot.publicParkingLotId;
          const isFull = lot.availableSpaces <= 0;
          const isLow = lot.availableSpaces > 0 && lot.availableSpaces <= 5;
          const icon = createPublicLotMarkerIcon(lot.availableSpaces, isSelected);

          return (
            <Marker
              key={`public-lot-${lot.publicParkingLotId}`}
              position={[lot.latitude, lot.longitude]}
              icon={icon}
              zIndexOffset={isSelected ? 860 : 530}
              eventHandlers={{
                click: () => {
                  setActiveStationPopup(null);
                  onPublicLotClick?.(lot);
                },
              }}
            >
              <Popup autoPan={false}>
                <div className="w-[230px] text-[11px] leading-snug select-none space-y-2 p-0.5">
                  {/* Public Facility Photo */}
                  <div className="w-full h-24 rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200/80 dark:border-white/10 shadow-xs">
                    <img
                      src={getPublicLotPhotoUrl(lot.facilityPhotoUrl)}
                      alt={lot.lotName}
                      onError={(e) => {
                        const target = e.currentTarget;
                        if (target.src !== DEFAULT_PUBLIC_PARKING_PHOTO) {
                          target.src = DEFAULT_PUBLIC_PARKING_PHOTO;
                        }
                      }}
                      className="w-full h-full object-cover"
                      loading="lazy"
                    />
                  </div>

                  <div className="flex items-start justify-between gap-1.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1 text-[9.5px] uppercase font-bold text-indigo-600 dark:text-indigo-400">
                        <Layers className="w-3 h-3 shrink-0" />
                        <span>Public Drive-In</span>
                      </div>
                      <h4 className="font-bold text-slate-900 dark:text-white text-[12px] truncate mt-0.5" title={lot.lotName}>
                        {lot.lotName}
                      </h4>
                    </div>
                    <span
                      className={`text-[9.5px] font-bold px-1.5 py-0.5 rounded-full shrink-0 flex items-center gap-1 ${
                        isFull
                          ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                          : isLow
                          ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                          : 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                      }`}
                    >
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                      {isFull ? 'FULL' : `${lot.availableSpaces} bays`}
                    </span>
                  </div>

                  <div className="text-slate-500 dark:text-slate-400 text-[10px] flex items-center gap-1 truncate">
                    <MapPin className="w-3 h-3 shrink-0 text-[#0071e3]" />
                    <span className="truncate">{lot.address}</span>
                  </div>

                  <div className="bg-slate-100/90 dark:bg-[#1E1E24] rounded-xl p-2 border border-slate-200/80 dark:border-white/10 space-y-1 text-[10px]">
                    <div className="flex justify-between items-center">
                      <span className="text-slate-500">Tariff:</span>
                      <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                        {lot.flatRatePerEntry
                          ? `Flat RM ${lot.flatRatePerEntry.toFixed(2)}/entry`
                          : `RM ${lot.hourlyRate.toFixed(2)}/hr`}
                      </span>
                    </div>
                    {lot.nearestStationName && (
                      <div className="flex justify-between items-center">
                        <span className="text-slate-500">Transit:</span>
                        <span className="font-medium text-[#0071e3] truncate max-w-[120px]">
                          {lot.nearestStationName} {lot.distanceToStation ? `(~${lot.distanceToStation}m)` : ''}
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between items-center">
                      <span className="text-slate-500">Capacity:</span>
                      <span className="font-semibold text-slate-700 dark:text-slate-300">
                        {lot.totalCapacity} total bays
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 pt-0.5">
                    <button
                      type="button"
                      onClick={() => onPublicLotClick?.(lot)}
                      className="flex-1 h-7 rounded-lg bg-slate-200 dark:bg-white/10 hover:bg-slate-300 dark:hover:bg-white/20 text-slate-800 dark:text-white font-medium text-[10px] flex items-center justify-center transition cursor-pointer"
                    >
                      <span>View Details</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => navigate(`/public-pay?lot=${lot.publicParkingLotId}`)}
                      className="flex-1 h-7 rounded-lg bg-[#0071e3] hover:bg-[#0077ed] text-white font-medium text-[10px] flex items-center justify-center gap-1 transition shadow-xs cursor-pointer"
                    >
                      <span>Drive-In</span>
                      <ExternalLink className="w-2.5 h-2.5" />
                    </button>
                  </div>
                </div>
              </Popup>
            </Marker>
          );
        })}
      </MapContainer>

      {/* Mobile scrim when Lines, Bus Routes, or Legend bottom sheet is open */}
      {!targetSpot && (openPanel === 'lines' || openPanel === 'busRoutes' || openPanel === 'legend') && (
        <div
          className="sm:hidden absolute inset-0 z-[1000] bg-black/30 backdrop-blur-[1px]"
          onClick={() => setOpenPanel(null)}
          aria-hidden="true"
        />
      )}

      {/* Rail Lines Filter Panel (Sibling of .map-toolbar so overflow-x-auto never clips it) */}
      {!targetSpot && openPanel === 'lines' && (
        <LineControlPanel
          visibleLines={visibleLines}
          lineColorsByRoute={lineColorsByRoute}
          onToggle={handleLineToggle}
          onToggleAll={handleToggleAllLines}
          onClose={() => setOpenPanel(null)}
          isLoading={gtfsLoading}
        />
      )}

      {/* Rapid KL Bus Routes Panel (Sibling of .map-toolbar so overflow-x-auto never clips it) */}
      {!targetSpot && openPanel === 'busRoutes' && (
        <div
          id="bus-routes-panel"
          data-map-control
          role="dialog"
          aria-label="Rapid KL bus routes"
          className={`${MAP_PANEL_BASE_CLASS} sm:w-[336px] text-xs`}
        >
          <div
            className="sm:hidden w-9 h-1 rounded-full bg-slate-300 dark:bg-white/25 mx-auto mt-2 shrink-0"
            aria-hidden="true"
          />
          <div className="flex items-center justify-between gap-2 px-4 py-2.5 sm:px-3.5 border-b border-slate-100 dark:border-white/10 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <Bus className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <h3 className="font-bold text-slate-900 dark:text-white text-sm truncate">
                Rapid KL Bus Routes
              </h3>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {effectiveBusRoute && (
                <button
                  type="button"
                  onClick={() => handleSelectRoute(null)}
                  className="inline-flex items-center justify-center px-2.5 py-1 sm:min-h-8 rounded-lg text-[11px] font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/15 transition-colors"
                >
                  Clear route
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpenPanel(null)}
                className="inline-flex items-center justify-center min-h-11 min-w-11 md:min-h-8 md:min-w-8 rounded-lg text-slate-400 hover:text-slate-600 dark:text-zinc-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/10 transition-colors"
                aria-label="Close bus routes"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="p-2.5 border-b border-slate-100 dark:border-white/10 shrink-0">
            <div className="relative flex items-center">
              <Search
                className="pointer-events-none absolute left-3 w-4 h-4 md:w-3.5 md:h-3.5 text-slate-400 dark:text-zinc-400"
                aria-hidden="true"
              />
              <input
                type="search"
                inputMode="search"
                enterKeyHint="search"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="Search routes (e.g. T776, 770, 400)..."
                aria-label="Search bus routes"
                value={busRouteSearch}
                onChange={(e) => setBusRouteSearch(e.target.value)}
                className="w-full h-11 md:h-9 pl-9 md:pl-8 pr-11 md:pr-8 text-base md:text-xs bg-slate-100/80 dark:bg-white/10 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-400 border border-slate-200/80 dark:border-white/10 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-emerald-500"
              />
              {busRouteSearch && (
                <button
                  type="button"
                  onClick={() => setBusRouteSearch('')}
                  aria-label="Clear bus route search"
                  className="absolute right-0.5 md:right-1 flex h-10 w-10 md:h-7 md:w-7 items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 dark:text-zinc-400 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-white/10 transition-colors"
                >
                  <X className="w-4 h-4 md:w-3.5 md:h-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2 space-y-2">
            {/* Section 1: Connecting routes passing near parking spot to station */}
            {selectedSpot && selectedSpotConnectingRoutes.length > 0 && !trimmedBusSearch && (
              <div>
                <div className="text-[10px] font-bold text-emerald-700 dark:text-emerald-400 uppercase tracking-wider px-2 py-1">
                  Connecting to this Parking Bay
                </div>
                <div className="space-y-1">
                  {selectedSpotConnectingRoutes.map((cr) => (
                    <BusRouteListRow
                      key={`conn-${cr.route.routeId}`}
                      route={cr.route}
                      selected={effectiveBusRoute?.toUpperCase() === cr.route.shortName.toUpperCase()}
                      liveCount={getLiveBusCount(cr.route.shortName, cr.route.routeId)}
                      highlighted
                      subtitle={
                        cr.nearestStopToSpot
                          ? `${cr.distanceToSpotMeters}m walk to ${cr.nearestStopToSpot.stop.stopName}`
                          : `Passes within ${cr.distanceToSpotMeters}m`
                      }
                      onSelect={() => handleSelectRoute(cr.route.shortName)}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* Section 2: Routes serving the selected station */}
            {visibleStationServingRoutes.length > 0 && (
              <div>
                <div className="text-[10px] font-bold text-slate-500 dark:text-zinc-400 uppercase tracking-wider px-2 py-1">
                  Serving {selectedStation || 'Selected Station'}
                </div>
                <div className="space-y-1">
                  {visibleStationServingRoutes.map((r) => (
                    <BusRouteListRow
                      key={`srv-${r.routeId}`}
                      route={r}
                      selected={effectiveBusRoute?.toUpperCase() === r.shortName.toUpperCase()}
                      liveCount={getLiveBusCount(r.shortName, r.routeId)}
                      onSelect={() => handleSelectRoute(r.shortName)}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* Section 3: Matching / All Rapid Bus KL Routes */}
            {remainingBusRoutes.length > 0 ? (
              <div>
                <div className="text-[10px] font-bold text-slate-400 dark:text-zinc-400 uppercase tracking-wider px-2 py-1">
                  {trimmedBusSearch
                    ? `Matching Routes (${remainingBusRoutes.length})`
                    : visibleStationServingRoutes.length > 0
                    ? `Other Rapid Bus Routes (${remainingBusRoutes.length})`
                    : `All Rapid Bus Routes (${remainingBusRoutes.length})`}
                </div>
                <div className="space-y-1">
                  {remainingBusRoutes.slice(0, 50).map((r) => (
                    <BusRouteListRow
                      key={r.routeId}
                      route={r}
                      selected={effectiveBusRoute?.toUpperCase() === r.shortName.toUpperCase()}
                      liveCount={getLiveBusCount(r.shortName, r.routeId)}
                      onSelect={() => handleSelectRoute(r.shortName)}
                    />
                  ))}
                </div>
              </div>
            ) : (
              visibleStationServingRoutes.length === 0 && (
                <div className="py-8 px-4 text-center space-y-1.5">
                  <p className="text-xs font-semibold text-slate-700 dark:text-zinc-200">
                    No matching bus routes found
                  </p>
                  <p className="text-[11px] text-slate-400 dark:text-zinc-400">
                    Try a route code like T776, 770, or a station name.
                  </p>
                </div>
              )
            )}
          </div>
        </div>
      )}

      {/* Map Legend Modal */}
      <MapLegendModal
        isOpen={!targetSpot && openPanel === 'legend'}
        onClose={() => setOpenPanel(null)}
      />

      {/* GTFS Data Loading Overlay */}
      {!targetSpot && gtfsLoading && (
        <div className="absolute inset-0 z-[1001] bg-white/70 dark:bg-black/60 backdrop-blur-sm flex items-center justify-center rounded-2xl">
          <div className="flex items-center gap-3 bg-white dark:bg-[#1c1c1e] border border-slate-200 dark:border-white/12 shadow-lg px-5 py-3 rounded-xl">
            <Loader2 size={20} className="animate-spin text-blue-600 dark:text-blue-400" />
            <span className="text-sm font-semibold text-slate-700 dark:text-zinc-200">Loading map data...</span>
          </div>
        </div>
      )}

      {/* GTFS Error Banner */}
      {!targetSpot && gtfsError && (
        <div className="absolute top-16 left-4 right-4 z-[1001] bg-red-50 dark:bg-red-950/90 border border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-200 text-xs px-4 py-2 rounded-lg shadow">
          ⚠️ Rail data unavailable: {gtfsError}
        </div>
      )}

      {/* Top Bar: Station Indicator (mobile only), Radius, Lines, Bus Routes & Legend */}
      {!targetSpot && <div className="map-toolbar absolute top-3 left-3 right-3 z-[800] flex items-center justify-between gap-2.5 overflow-x-auto no-scrollbar pointer-events-none">
        {/* Left: Active Station control (mobile only; on desktop the sidebar handles stations).
            On phones it gets its own full-width row: picking a station is the screen's primary job. */}
        <div className="map-toolbar__station-wrap pointer-events-auto flex shrink-0 items-center lg:hidden">
          <button
            type="button"
            data-map-control
            onClick={() => setOpenPanel((panel) => panel === 'stations' ? null : 'stations')}
            aria-expanded={openPanel === 'stations'}
            aria-haspopup="dialog"
            aria-controls="station-picker"
            aria-label={selectedStation ? `Station: ${selectedStation}. Change station` : 'Choose a station'}
            className="map-toolbar__station map-capsule shrink-0 !inline-flex !items-center !gap-2 !whitespace-nowrap !rounded-full !py-1.5 !pl-1.5 !pr-3.5 !justify-start text-left cursor-pointer"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
              whiteSpace: 'nowrap',
              flexShrink: 0,
              padding: '6px 14px 6px 6px',
              borderRadius: '9999px',
            }}
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#007aff] text-white" aria-hidden="true">
              <Train className="h-4 w-4" />
            </span>
            <span className="text-[13px] font-medium text-[#1d1d1f] dark:text-white whitespace-nowrap">
              {selectedStation || 'Start here'}
            </span>
            <ChevronDown className={`h-4 w-4 shrink-0 text-[#8e8e93] transition-transform ${openPanel === 'stations' ? 'rotate-180' : ''}`} aria-hidden="true" />
          </button>
        </div>

        {/* Right: Radius Filter, Lines Toggle, Bus Routes Toggle, Legend */}
        <div className="map-toolbar__filters pointer-events-auto flex items-center gap-2 flex-nowrap shrink-0 ml-auto">
          {/* Radius Filter — auto-refilters nearby spots on change */}
          <SystemSelect
            value={distanceRadius}
            onChange={(e) => {
              onDistanceRadiusChange(Number(e.target.value));
            }}
            aria-label="Parking search radius"
            className="map-toolbar__radius map-capsule workspace-map-control whitespace-nowrap px-3.5 text-[13px] font-semibold"
          >
            <option value={300}>Within 300m</option>
            <option value={500}>Within 500m</option>
            <option value={1000}>Within 1km</option>
            <option value={2000}>Within 2km</option>
            <option value={3000}>Within 3km</option>
            <option value={5000}>Within 5km</option>
          </SystemSelect>

          {/* Rail Lines Toggle */}
          <button
            type="button"
            data-map-control
            onClick={() => setOpenPanel((panel) => panel === 'lines' ? null : 'lines')}
            aria-expanded={openPanel === 'lines'}
            aria-controls="rail-lines-panel"
            className="map-capsule workspace-map-control flex items-center gap-1.5 whitespace-nowrap px-3.5 text-[13px] font-semibold"
          >
            <Layers className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
            <span>Lines</span>
            {hiddenLineCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-blue-600/12 dark:bg-blue-400/20 text-blue-700 dark:text-blue-300 text-[10px] font-bold tabular-nums leading-none">
                {visibleLineCount}/{totalLineCount}
              </span>
            )}
            <ChevronDown className={`h-3.5 w-3.5 text-slate-400 transition-transform ${openPanel === 'lines' ? 'rotate-180' : ''}`} />
          </button>

          {/* Selective Rapid KL Bus Route Dropdown Filter */}
          <button
            type="button"
            data-map-control
            onClick={() => setOpenPanel((panel) => panel === 'busRoutes' ? null : 'busRoutes')}
            aria-expanded={openPanel === 'busRoutes'}
            aria-controls="bus-routes-panel"
            className={`map-capsule workspace-map-control flex items-center gap-1.5 whitespace-nowrap px-3.5 text-[13px] font-semibold ${
              effectiveBusRoute ? 'is-active-bus' : ''
            }`}
          >
            <Bus className={`h-3.5 w-3.5 shrink-0 ${effectiveBusRoute ? 'text-white' : 'text-emerald-600 dark:text-emerald-400'}`} />
            {effectiveBusRoute ? (
              <span>{`Route ${effectiveBusRoute}`}</span>
            ) : (
              <span>
                <span className="sm:hidden">Bus</span>
                <span className="hidden sm:inline">Bus Routes</span>
              </span>
            )}
            {effectiveBusRoute ? (
              <span
                onClick={(e) => {
                  e.stopPropagation();
                  handleSelectRoute(null);
                }}
                className="ml-0.5 hover:bg-emerald-700 rounded-full w-4 h-4 flex items-center justify-center text-[10px] cursor-pointer"
                title="Clear bus route"
              >
                ✕
              </span>
            ) : (
              <ChevronDown className={`h-3.5 w-3.5 text-slate-400 transition-transform ${openPanel === 'busRoutes' ? 'rotate-180' : ''}`} />
            )}
          </button>

          {/* Legend Button */}
          <button
            type="button"
            data-map-control
            onClick={() => setOpenPanel((panel) => panel === 'legend' ? null : 'legend')}
            aria-expanded={openPanel === 'legend'}
            aria-controls="map-legend-modal"
            className="map-capsule workspace-map-control flex items-center gap-1.5 whitespace-nowrap px-3.5 text-[13px] font-semibold"
          >
            <Info className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
            <span>Legend</span>
          </button>
        </div>
      </div>}

      {/* Floating My Location Button */}
      {(!targetSpot || journeyTab === 'drive') && <button
        type="button"
        onClick={handleLocateUser}
        title={effectiveUserLocation ? 'Center map on your location' : 'Locate your current position'}
        aria-label={effectiveUserLocation ? 'Center map on your location' : 'Locate your current position'}
        className={`map-relocate-btn ${
          effectiveUserLocation ? 'text-blue-600 border-blue-300 bg-blue-50/70' : 'text-slate-600'
        }`}
      >
        {effectiveStatus === 'locating' ? (
          <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
        ) : (
          <LocateFixed className={`w-4 h-4 ${effectiveUserLocation ? 'text-blue-600' : 'text-slate-500'}`} />
        )}
      </button>}

      <StationPickerSheet
        open={openPanel === 'stations'}
        onClose={() => setOpenPanel(null)}
        query={stationFilter}
        onQueryChange={setStationFilter}
        selectedStation={selectedStation}
        onSelectStation={handleListStationClick}
        nearestStations={nearestStations}
        listStations={listStations}
        showNearest={showNearest}
        distanceFor={(name) =>
          stationDistances.get(name) ?? stationDistances.get(normalizeStationKey(name))
        }
        ringFor={(name) => metaForStation(name)?.ring}
        hasUserLocation={Boolean(effectiveUserLocation)}
        locationStatus={effectiveStatus}
        onRequestLocation={onRequestLocation}
      />

      {!targetSpot && effectiveBusRoute && (
        <div data-map-control className="map-bottom-stack absolute bottom-4 left-3 right-14 z-[800] pointer-events-none">
          {/* 1. Floating Active Bus Route Filter Pill */}
          {effectiveBusRoute && (
            <div className="pointer-events-auto bg-slate-900/95 text-white backdrop-blur-md px-3 py-1.5 rounded-2xl shadow-xl border border-white/15 flex items-center gap-2.5 text-xs animate-slide-up w-auto max-w-full sm:max-w-md">
              <div className="px-2 h-6 rounded-md bg-emerald-600 flex items-center justify-center font-bold font-mono text-white text-[10.5px] shrink-0 shadow-xs">
                {effectiveBusRoute}
              </div>
              <div className="min-w-0 pr-1">
                <div className="font-bold text-white truncate text-[11px] leading-tight">
                  {activeRouteDetails?.longName || `Rapid KL Route ${effectiveBusRoute}`}
                </div>
                <div className="text-[9.5px] flex items-center gap-1.5 mt-0.5 truncate" style={{ color: '#86efac' }}>
                  <span>{activeRouteDetails?.stops?.length || 0} stops</span>
                  {displayVehicles.length > 0 && (
                    <>
                      <span>·</span>
                      <span className="text-white/90">{displayVehicles.length} live bus{displayVehicles.length === 1 ? '' : 'es'}</span>
                    </>
                  )}
                  {nearestStopToActiveSpot && (
                    <>
                      <span>·</span>
                      <span className="font-semibold" style={{ color: '#5eead4' }}>
                        🚶 {nearestStopToActiveSpot.distanceMeters}m walk
                      </span>
                    </>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0 ml-auto">
                <button
                  type="button"
                  onClick={() => handleSelectRoute(effectiveBusRoute)}
                  className="h-6 px-2 rounded-md bg-white/15 hover:bg-white/25 text-white text-[10px] font-semibold transition flex items-center justify-center"
                >
                  Focus
                </button>
                <button
                  type="button"
                  onClick={() => handleSelectRoute(null)}
                  className="w-6 h-6 rounded-md bg-white/10 hover:bg-rose-600 hover:text-white text-slate-300 flex items-center justify-center text-[11px] font-bold transition"
                  title="Clear bus route"
                >
                  ✕
                </button>
              </div>
            </div>
          )}

        </div>
      )}
      </div>
    </div>
  );
}
