import React, { Fragment, memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ChevronDown, Layers, Maximize, Minimize, Ruler, Search, Trash2, X } from 'lucide-react';
import 'leaflet/dist/leaflet.css';
import {
  CircleMarker,
  MapContainer,
  Polygon,
  Polyline,
  TileLayer,
  Tooltip,
  useMap,
  useMapEvents,
} from 'react-leaflet';
import { useQuery } from '@tanstack/react-query';
import { getCentrosMapa } from '../../../api/api-centros';
import { apiClient } from '../../../api/apiClient';

const CONCESSION_COLOR = '#22c55e';
const HARVEST_COLOR = '#f59e0b';
const CLOSED_COLOR = '#ef4444';
const INACTIVE_COLOR = '#a855f7';
const SUSPENDED_COLOR = '#f97316';

const ESTADO_CONCESION_OPTIONS = [
  { key: 'all',       label: 'Todas' },
  { key: 'abierta',   label: 'Abierta',   color: CONCESSION_COLOR },
  { key: 'inactiva',  label: 'Inactiva',  color: INACTIVE_COLOR },
  { key: 'eliminada', label: 'Eliminada', color: CLOSED_COLOR },
];

const SANITARIO_ANALYSIS_OPTIONS = [
  { key: 'all', label: 'Todos' },
  { key: 'VAM', label: 'VAM' },
  { key: 'VDM', label: 'VDM' },
  { key: 'VPM', label: 'VPM' },
  // Capa aparte: hallazgos oficiales mrSAT de los últimos 30 días SIN fecha
  // (mr_20/mrmrst01). No es el último muestreo.
  { key: 'H30_VDM', label: 'VDM 30 días', grupo: 'VDM', capa30d: true },
  { key: 'H30_VPM', label: 'VPM 30 días', grupo: 'VPM', capa30d: true },
];

function getCentroHallazgos30d(centro) {
  return Array.isArray(centro?.hallazgos30d?.grupos) ? centro.hallazgos30d.grupos : [];
}

function matchesSanitarioOption(centro, optionKey) {
  if (optionKey === 'all') return true;
  const option = SANITARIO_ANALYSIS_OPTIONS.find((o) => o.key === optionKey);
  if (option?.capa30d) return getCentroHallazgos30d(centro).includes(option.grupo);
  return getCentroLatestAnalyses(centro).some((tipo) => normalizeText(tipo) === normalizeText(optionKey));
}

const SANITARIO_STATUS_CONFIG = {
  rojo:     { label: 'Bloqueada',   badge: 'mx-badge-danger'  },
  naranja:  { label: 'Alerta',      badge: 'mx-badge-warning' },
  amarillo: { label: 'Observación', badge: 'mx-badge-warning' },
  verde:    { label: 'OK',          badge: 'mx-badge-success' },
  gris:     { label: 'Sin datos',   badge: 'mx-badge-muted'   },
};

function getPolygonColor(centro, isHarvestActive) {
  if (isHarvestActive) return HARVEST_COLOR;
  const estado = String(centro.estadoAreaSernapesca || '').toLowerCase();
  if (estado === 'eliminada') return CLOSED_COLOR;
  if (estado === 'inactiva') return INACTIVE_COLOR;
  if (estado === 'suspendida') return SUSPENDED_COLOR;
  return CONCESSION_COLOR;
}
const SATELLITE_LAYER = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
// Capa gratuita de Esri (sin API key) con caminos, límites y nombres de
// lugares (comunas, localidades) — se superpone al satelital para dar el
// mismo tipo de referencia geográfica que Google Maps, sin depender de un
// proveedor pago nuevo.
const REFERENCE_LAYER = 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}';

const LABEL_CONFIG = {
  alta: { label: 'Alta', showZoom: 10, providerZoom: 13 },
  media: { label: 'Media', showZoom: 12, providerZoom: 14 },
  baja: { label: 'Baja', showZoom: 14, providerZoom: 99 },
};

function InvalidateSize({ trigger }) {
  const map = useMap();

  useEffect(() => {
    const timer = setTimeout(() => {
      map.invalidateSize();
    }, 150);
    return () => clearTimeout(timer);
  }, [map, trigger]);

  useEffect(() => {
    const handleResize = () => map.invalidateSize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [map]);

  return null;
}

function normalizeText(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeAreaText(value) {
  return normalizeText(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function matchesAreaFilter(area, selectedArea) {
  const candidate = normalizeAreaText(area);
  const selected = normalizeAreaText(selectedArea);
  if (!candidate || !selected) return false;
  if (candidate === selected) return true;
  // SERNAPESCA puede entregar el mismo nombre con fecha y metadatos
  // agregados (ej. "Punta Terao / 12.11.2026 Área Estado área").
  if (selected.length < 4) return false;
  return candidate.includes(selected) || selected.includes(candidate);
}

function getCentroAreas(centro) {
  return [...new Set([
    ...(Array.isArray(centro?.areaPSMBs) ? centro.areaPSMBs : []),
    centro?.areaPSMB,
    ...(Array.isArray(centro?.sanitario?.areas) ? centro.sanitario.areas.map((area) => area.areaPSMB) : []),
  ].map((area) => String(area || '').trim()).filter(Boolean))];
}

// Grupos (VAM/VDM/VPM) con presencia en el ÚLTIMO resultado de cada área
// vinculada al centro. El backend aplica la regla (utils/sanitarioPresencia):
// fecha más reciente por grupo; NO DETECTADO / MENOR AL LÍMITE no cuentan.
// Buscador, filtro, contadores y marcadores usan solo esta función.
function getCentroLatestAnalyses(centro) {
  const areaSummaries = Array.isArray(centro?.sanitario?.areas) ? centro.sanitario.areas : [];
  const summaries = areaSummaries.length
    ? areaSummaries.map((area) => area.ultimoMuestreo).filter(Boolean)
    : [centro?.sanitario?.ultimoMuestreo].filter(Boolean);
  return [...new Set(summaries.flatMap((summary) => summary.analisis || []).filter(Boolean))];
}

function matchesCentroFilters(centro, {
  query = '',
  concessionFilter = 'all',
  estadoFilter = 'all',
  areaFilter = 'all',
  sanitarioFilter = 'all',
  harvestKeys = { codes: new Set(), providers: new Set() },
} = {}) {
  const normalizedQuery = String(query || '').trim().toLowerCase();
  const matchesSearch = !normalizedQuery || [
    centro.code,
    centro.proveedor,
    centro.codigoArea,
    ...getCentroAreas(centro),
  ].filter(Boolean).join(' ').toLowerCase().includes(normalizedQuery);

  const inHarvest = harvestKeys.codes.has(centro.codeNorm)
    || harvestKeys.providers.has(centro.proveedorNorm);
  const matchesHarvest = concessionFilter === 'all' || inHarvest;

  const estadoVal = String(centro.estadoAreaSernapesca || '').toLowerCase();
  const matchesEstado = estadoFilter === 'all'
    || (estadoFilter === 'abierta' ? (!estadoVal || estadoVal === 'abierta') : estadoVal === estadoFilter);

  const matchesArea = areaFilter === 'all'
    || getCentroAreas(centro).some((area) => matchesAreaFilter(area, areaFilter));

  const matchesSanitario = matchesSanitarioOption(centro, sanitarioFilter);

  return matchesSearch && matchesHarvest && matchesEstado && matchesArea && matchesSanitario;
}

function normalizeCentroCoords(coords) {
  return (Array.isArray(coords) ? coords : [])
    .map((point) => ({ lat: Number(point?.lat), lng: Number(point?.lng) }))
    .filter((point) => Number.isFinite(point.lat) && Number.isFinite(point.lng));
}

function formatSanitarioDate(value) {
  if (!value) return 'Sin fecha';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Sin fecha' : date.toLocaleDateString('es-CL');
}

function startOfWeek(date = new Date()) {
  const d = new Date(date);
  const day = d.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  d.setHours(0, 0, 0, 0);
  return d;
}

function endOfWeek(date = new Date()) {
  const d = startOfWeek(date);
  d.setDate(d.getDate() + 6);
  d.setHours(23, 59, 59, 999);
  return d;
}

function isProgramActiveThisWeek(program) {
  const from = program?.vigenciaDesde ? new Date(program.vigenciaDesde) : null;
  const to = program?.vigenciaHasta ? new Date(program.vigenciaHasta) : null;
  if (!from || !to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return false;
  const weekStart = startOfWeek();
  const weekEnd = endOfWeek();
  return from <= weekEnd && to >= weekStart;
}

function distanceMeters(a, b) {
  const radius = 6371000;
  const lat1 = a.lat * Math.PI / 180;
  const lat2 = b.lat * Math.PI / 180;
  const deltaLat = (b.lat - a.lat) * Math.PI / 180;
  const deltaLng = (b.lng - a.lng) * Math.PI / 180;
  const h = Math.sin(deltaLat / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLng / 2) ** 2;
  return 2 * radius * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function formatMeters(meters) {
  return `${Math.round(meters || 0).toLocaleString('es-CL')} m`;
}

function MapViewportHandler({ onViewportChange, setZoom }) {
  const map = useMapEvents({
    moveend: () => {
      onViewportChange(map.getBounds().pad(0.35));
    },
    zoomend: () => {
      setZoom(map.getZoom());
      onViewportChange(map.getBounds().pad(0.35));
    },
  });

  useEffect(() => {
    setZoom(map.getZoom());
    onViewportChange(map.getBounds().pad(0.35));
  }, [map, onViewportChange, setZoom]);

  return null;
}

function MeasureLayer({ enabled, points, onAddPoint }) {
  useMapEvents({
    click: (event) => {
      if (!enabled) return;
      onAddPoint({ lat: event.latlng.lat, lng: event.latlng.lng });
    },
  });

  if (!points.length) return null;

  const positions = points.map((point) => [point.lat, point.lng]);
  const segmentMeters = points.map((point, index) => {
    if (index === 0) return 0;
    return distanceMeters(points[index - 1], point);
  });

  return (
    <>
      <Polyline positions={positions} pathOptions={{ color: '#f97316', weight: 3, dashArray: '6 6' }} />
      {points.map((point, index) => (
        <CircleMarker
          key={`${point.lat}-${point.lng}-${index}`}
          center={[point.lat, point.lng]}
          radius={5}
          pathOptions={{ color: '#f97316', fillColor: '#fff7ed', fillOpacity: 1, weight: 2 }}
        >
          {index > 0 && (
            <Tooltip permanent direction="top" offset={[0, -8]} className="map-measure-tooltip">
              {formatMeters(segmentMeters[index])}
            </Tooltip>
          )}
        </CircleMarker>
      ))}
    </>
  );
}

const CentroPolygon = memo(function CentroPolygon({
  centro,
  color,
  labelLevel,
  zoom,
  isHarvestActive,
  isFocused,
  isMeasuring,
  onSelect,
  onMeasurePoint,
}) {
  const labelSettings = LABEL_CONFIG[labelLevel] || LABEL_CONFIG.media;
  const showLabel = zoom >= labelSettings.showZoom;
  const showProvider = zoom >= labelSettings.providerZoom;

  return (
    <Polygon
      positions={centro.coordsPositions}
      pathOptions={{
        color: isFocused ? '#38bdf8' : color,
        fillColor: isFocused ? '#38bdf8' : color,
        fillOpacity: isFocused ? 0.48 : (isHarvestActive ? 0.34 : 0.22),
        weight: isFocused ? 5 : (isHarvestActive ? 3 : 2),
      }}
      eventHandlers={{
        click: (event) => {
          if (isMeasuring) {
            if (event.originalEvent) {
              event.originalEvent._stopped = true;
              event.originalEvent.stopPropagation?.();
            }
            onMeasurePoint({ lat: event.latlng.lat, lng: event.latlng.lng });
            return;
          }
          onSelect(centro);
        },
      }}
    >
      {showLabel ? (
        <Tooltip
          key={`tooltip-${centro._id}-${labelLevel}-${showProvider}`}
          permanent
          direction="center"
          className={`map-tooltip-custom label-${labelLevel}`}
        >
          <div className="tooltip-inner">
            <div className="tooltip-code">{centro.code}</div>
            {showProvider && <div className="tooltip-provider">{centro.proveedor}</div>}
          </div>
        </Tooltip>
      ) : (
        <Tooltip sticky className="map-tooltip-hover">
          <div className="tooltip-inner">
            <div className="tooltip-code">{centro.code}</div>
            <div className="tooltip-provider">{centro.proveedor}</div>
            {centro.estadoAreaSernapesca && (
              <div className="tooltip-estado">{centro.estadoAreaSernapesca}</div>
            )}
            {centro.hectareas != null && (
              <div className="tooltip-meta">{centro.hectareas} ha</div>
            )}
          </div>
        </Tooltip>
      )}
    </Polygon>
  );
});

const CentroPoint = memo(function CentroPoint({
  centro,
  color,
  isHarvestActive,
  isFocused,
  isMeasuring,
  onSelect,
  onMeasurePoint,
}) {
  return (
    <CircleMarker
      center={[centro.centerLat, centro.centerLng]}
      radius={isFocused ? 8 : 5}
      pathOptions={{
        color: isFocused ? '#38bdf8' : color,
        fillColor: isFocused ? '#38bdf8' : color,
        fillOpacity: isFocused ? 0.9 : (isHarvestActive ? 0.8 : 0.65),
        weight: isFocused ? 3 : 2,
      }}
      eventHandlers={{
        click: (event) => {
          if (isMeasuring) {
            if (event.originalEvent) {
              event.originalEvent._stopped = true;
              event.originalEvent.stopPropagation?.();
            }
            onMeasurePoint({ lat: event.latlng.lat, lng: event.latlng.lng });
            return;
          }
          onSelect(centro);
        },
      }}
    >
      <Tooltip sticky className="map-tooltip-hover">
        <div className="tooltip-inner">
          <div className="tooltip-code">{centro.code}</div>
          <div className="tooltip-provider">{centro.proveedor}</div>
          {centro.areaPSMB && <div className="tooltip-estado">{centro.areaPSMB}</div>}
        </div>
      </Tooltip>
    </CircleMarker>
  );
});

export default function CentrosMap() {
  const selectedTenantDb = localStorage.getItem('selected_tenant_db') || '';
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [searchTerm, setSearchTerm] = useState('');
  const [searchDropdownDismissed, setSearchDropdownDismissed] = useState(false);
  const [concessionFilter, setConcessionFilter] = useState('all');
  const [estadoFilter, setEstadoFilter] = useState('all');
  const [estadoDropdownOpen, setEstadoDropdownOpen] = useState(false);
  const [areaFilter, setAreaFilter] = useState('all');
  const [areaDropdownOpen, setAreaDropdownOpen] = useState(false);
  const [sanitarioFilter, setSanitarioFilter] = useState('all');
  const [sanitarioDropdownOpen, setSanitarioDropdownOpen] = useState(false);
  const estadoDropdownRef = useRef(null);
  const areaDropdownRef = useRef(null);
  const sanitarioDropdownRef = useRef(null);
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (estadoDropdownRef.current && !estadoDropdownRef.current.contains(e.target)) {
        setEstadoDropdownOpen(false);
      }
    };
    if (estadoDropdownOpen) document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [estadoDropdownOpen]);
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (areaDropdownRef.current && !areaDropdownRef.current.contains(e.target)) {
        setAreaDropdownOpen(false);
      }
    };
    if (areaDropdownOpen) document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [areaDropdownOpen]);
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (sanitarioDropdownRef.current && !sanitarioDropdownRef.current.contains(e.target)) {
        setSanitarioDropdownOpen(false);
      }
    };
    if (sanitarioDropdownOpen) document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [sanitarioDropdownOpen]);
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const [labelLevel, setLabelLevel] = useState('media');
  const [showReferenceLayer, setShowReferenceLayer] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(Boolean(document.fullscreenElement));
  const [isMeasuring, setIsMeasuring] = useState(false);
  const [measurePoints, setMeasurePoints] = useState([]);
  const [selectedCentro, setSelectedCentro] = useState(null);
  const [focusedCentroCode, setFocusedCentroCode] = useState('');
  const [zoom, setZoom] = useState(9);
  const [mapInstance, setMapInstance] = useState(null);
  const [viewportBounds, setViewportBounds] = useState(null);
  const selectedCentroCode = searchParams.get('centro') || '';

  const { data = [], isLoading: loading } = useQuery({
    queryKey: ['centros', 'mapa'],
    queryFn: ({ signal }) => getCentrosMapa({ signal }),
    enabled: Boolean(selectedTenantDb),
    staleTime: 5 * 60_000,
  });

  const { data: programasRes = { items: [] } } = useQuery({
    queryKey: ['programa-cosecha', 'mapa-centros'],
    queryFn: ({ signal }) => apiClient.get('/programa-cosecha?estado=activo', { signal }),
    enabled: Boolean(selectedTenantDb),
    staleTime: 60_000,
  });

  const harvestKeys = useMemo(() => {
    const programas = Array.isArray(programasRes?.items) ? programasRes.items : [];
    const activePrograms = programas.filter(isProgramActiveThisWeek);
    return {
      codes: new Set(activePrograms.map((program) => normalizeText(program.centroCodigo)).filter(Boolean)),
      providers: new Set(activePrograms.map((program) => normalizeText(program.proveedorNombre)).filter(Boolean)),
    };
  }, [programasRes]);

  const measuredDistance = useMemo(() => {
    return measurePoints.reduce((total, point, index) => {
      if (index === 0) return total;
      return total + distanceMeters(measurePoints[index - 1], point);
    }, 0);
  }, [measurePoints]);

  // iOS Safari (y navegadores basados en WebKit en iOS) no implementan la
  // Fullscreen API para elementos genéricos — requestFullscreen() ahí no
  // existe o rechaza en silencio. Por eso el toggle no depende únicamente
  // del evento nativo: en esos casos cae a un fullscreen "de CSS" (fixed +
  // 100vw/100vh) manejado directamente por este estado de React.
  const handleToggleFullscreen = useCallback(() => {
    if (isFullscreen) {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      setIsFullscreen(false);
      return;
    }
    const canUseNativeFullscreen = document.fullscreenEnabled
      && typeof document.documentElement.requestFullscreen === 'function';
    if (canUseNativeFullscreen) {
      document.documentElement.requestFullscreen().catch(() => setIsFullscreen(true));
    } else {
      setIsFullscreen(true);
    }
  }, [isFullscreen]);

  // Sincroniza el estado si el fullscreen nativo se cierra desde fuera del
  // botón (tecla Esc, gesto del navegador, etc.) — solo aplica donde la
  // Fullscreen API nativa realmente se usó.
  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Efectos visuales del modo fullscreen (ocultar sidebar, bloquear scroll)
  // atados al estado de React, para que funcionen igual con fullscreen
  // nativo (desktop) y con el fallback de CSS (iOS).
  useEffect(() => {
    const sidebar = document.querySelector('.mx-sidebar');
    const speedDial = document.querySelector('.speed-dial');
    if (sidebar) sidebar.style.display = isFullscreen ? 'none' : 'flex';
    if (speedDial) speedDial.style.display = isFullscreen ? 'none' : '';
    document.body.style.overflow = isFullscreen ? 'hidden' : '';
    return () => {
      if (sidebar) sidebar.style.display = 'flex';
      if (speedDial) speedDial.style.display = '';
      document.body.style.overflow = '';
    };
  }, [isFullscreen]);

  const allowedCentros = useMemo(() => {
    return data.map((centro) => {
      const coords = normalizeCentroCoords(centro.coords);
      const latSum = coords.reduce((sum, point) => sum + Number(point.lat || 0), 0);
      const lngSum = coords.reduce((sum, point) => sum + Number(point.lng || 0), 0);
      return {
        ...centro,
        coords,
        coordsPositions: coords.map((point) => [point.lat, point.lng]),
        centerLat: coords.length ? latSum / coords.length : null,
        centerLng: coords.length ? lngSum / coords.length : null,
        codeNorm: normalizeText(centro.code),
        proveedorNorm: normalizeText(centro.proveedor),
      };
    }).filter((centro) => {
      return centro.coords.length > 0;
    });
  }, [data]);

  const handleViewportChange = useCallback((bounds) => {
    setViewportBounds({
      south: bounds.getSouth(),
      north: bounds.getNorth(),
      west: bounds.getWest(),
      east: bounds.getEast(),
    });
  }, []);

  // Todos los centros que matchean la búsqueda (sin cortar), para poder
  // ofrecer "ver todos" cuando el término matchea varios (ej: nombre de
  // empresa con muchos centros) en vez de forzar a elegir uno solo.
  const searchMatches = useMemo(() => {
    const query = deferredSearchTerm.trim().toLowerCase();
    if (query.length < 2) return [];
    return allowedCentros.filter((centro) => matchesCentroFilters(centro, {
      query,
      concessionFilter,
      estadoFilter,
      areaFilter,
      sanitarioFilter,
      harvestKeys,
    }));
  }, [allowedCentros, deferredSearchTerm, concessionFilter, estadoFilter, areaFilter, sanitarioFilter, harvestKeys]);

  const searchSuggestions = useMemo(() => searchMatches.slice(0, 10), [searchMatches]);

  const handleSelectSuggestion = useCallback((centro) => {
    setSearchTerm(centro.code || centro.proveedor || centro.areaPSMB || '');
    setFocusedCentroCode(normalizeText(centro.code));
    setSelectedCentro(null);
    setSearchDropdownDismissed(true);
    if (mapInstance && centro.coords?.length > 0) {
      const targetLat = centro.centerLat ?? centro.coords[0].lat;
      const targetLng = centro.centerLng ?? centro.coords[0].lng;
      mapInstance.flyTo([targetLat, targetLng], 16, { duration: 0.8 });
    }
  }, [mapInstance]);

  const handleViewAllMatches = useCallback(() => {
    if (!mapInstance) return;
    const allPoints = searchMatches.flatMap((centro) => centro.coordsPositions);
    if (!allPoints.length) return;
    setFocusedCentroCode('');
    setSelectedCentro(null);
    setSearchDropdownDismissed(true);
    if (allPoints.length === 1) {
      mapInstance.flyTo(allPoints[0], 16, { duration: 0.8 });
    } else {
      mapInstance.fitBounds(allPoints, { padding: [48, 48] });
    }
  }, [mapInstance, searchMatches]);

  const handleToggleMeasure = useCallback(() => {
    setIsMeasuring((value) => !value);
    setMeasurePoints([]);
  }, []);

  const handleAddMeasurePoint = useCallback((point) => {
    setMeasurePoints((points) => [...points, point]);
  }, []);

  const handleSelectCentro = useCallback((centro) => {
    if (isMeasuring) return;
    setSelectedCentro(centro);
  }, [isMeasuring]);

  useEffect(() => {
    const centroCode = String(selectedCentroCode || '').trim().toUpperCase();
    if (!centroCode || !allowedCentros.length) return;

    const target = allowedCentros.find((centro) => String(centro.code || '').trim().toUpperCase() === centroCode);
    if (!target) return;

    if (mapInstance && target.coords?.length > 0) {
      setFocusedCentroCode(target.codeNorm);
      const targetLat = target.centerLat ?? target.coords[0].lat;
      const targetLng = target.centerLng ?? target.coords[0].lng;
      mapInstance.flyTo([targetLat, targetLng], 16, { duration: 0.8 });
      setSearchParams({}, { replace: true });
    }
  }, [allowedCentros, mapInstance, selectedCentroCode, setSearchParams]);

  const estadoCounts = useMemo(() => {
    const counts = { inactiva: 0, eliminada: 0, abierta: 0 };
    for (const c of allowedCentros) {
      const e = String(c.estadoAreaSernapesca || '').toLowerCase();
      if (e === 'inactiva') counts.inactiva++;
      else if (e === 'eliminada') counts.eliminada++;
      else counts.abierta++;
    }
    return counts;
  }, [allowedCentros]);

  const sanitarioCounts = useMemo(() => {
    const counts = Object.fromEntries(SANITARIO_ANALYSIS_OPTIONS.filter((o) => o.key !== 'all').map((o) => [o.key, 0]));
    for (const centro of allowedCentros) {
      Object.keys(counts).forEach((key) => {
        if (matchesSanitarioOption(centro, key)) counts[key] += 1;
      });
    }
    return counts;
  }, [allowedCentros]);

  const areaOptions = useMemo(() => {
    const counts = new Map();
    for (const centro of allowedCentros) {
      for (const area of getCentroAreas(centro)) {
        const key = normalizeAreaText(area);
        if (!key) continue;
        const current = counts.get(key) || { key, label: area, count: 0 };
        current.count += 1;
        if (String(area).length < String(current.label).length) current.label = area;
        counts.set(key, current);
      }
    }
    return [
      { key: 'all', label: 'Todas', count: allowedCentros.length },
      ...[...counts.values()].sort((a, b) => a.label.localeCompare(b.label, 'es')),
    ];
  }, [allowedCentros]);

  const mapCentros = useMemo(() => {
    const query = deferredSearchTerm.trim().toLowerCase();
    const effectiveQuery = query.length >= 2 ? query : '';
    return allowedCentros.filter((centro) => {
      const matchesFilters = matchesCentroFilters(centro, {
        query: effectiveQuery,
        concessionFilter,
        estadoFilter,
        areaFilter,
        sanitarioFilter,
        harvestKeys,
      });

      const inViewport = effectiveQuery || !viewportBounds || (
        centro.centerLat >= viewportBounds.south &&
        centro.centerLat <= viewportBounds.north &&
        centro.centerLng >= viewportBounds.west &&
        centro.centerLng <= viewportBounds.east
      );

      return matchesFilters && inViewport;
    });
  }, [allowedCentros, deferredSearchTerm, concessionFilter, estadoFilter, areaFilter, sanitarioFilter, harvestKeys, viewportBounds]);

  const centerPosition = [-42.5, -73.5];

  const harvestCount = useMemo(() =>
    mapCentros.filter((c) => harvestKeys.codes.has(c.codeNorm) || harvestKeys.providers.has(c.proveedorNorm)).length,
    [mapCentros, harvestKeys]
  );

  return (
    <div className={`centros-map-container ${isFullscreen ? 'is-fullscreen' : ''}`}>
      <div className="map-toolbar">
        <div className="map-toolbar-left">
          <div className="centros-search-wrap map-search" style={{ position: 'relative' }}>
            <Search size={16} />
            <input
              type="text"
              placeholder="Buscar código, proveedor o área..."
              className="centros-search"
              value={searchTerm}
              onChange={(event) => {
                setSearchTerm(event.target.value);
                setFocusedCentroCode('');
                setSearchDropdownDismissed(false);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                if (searchMatches.length > 1) handleViewAllMatches();
                else if (searchSuggestions[0]) handleSelectSuggestion(searchSuggestions[0]);
              }}
            />
            {searchTerm && (
              <button
                type="button"
                className="map-search-clear"
                onClick={() => { setSearchTerm(''); setFocusedCentroCode(''); }}
                title="Limpiar búsqueda"
              >
                <X size={14} />
              </button>
            )}
            {searchSuggestions.length > 0 && !searchDropdownDismissed && (
              <div className="mx-search-dropdown">
                {searchMatches.length > 1 && (
                  <div
                    className="mx-search-item mx-search-item--all"
                    onClick={handleViewAllMatches}
                  >
                    <div className="search-item-main">Ver los {searchMatches.length} centros</div>
                  </div>
                )}
                {searchSuggestions.map((centro) => (
                  <div
                    key={centro._id}
                    className="mx-search-item"
                    onClick={() => handleSelectSuggestion(centro)}
                  >
                    <div className="search-item-main">{centro.code}</div>
                    <div className="search-item-sub">{[centro.proveedor, centro.areaPSMB].filter(Boolean).join(' · ')}</div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {!loading && selectedTenantDb && (
            <div className="map-estado-dropdown map-area-dropdown" ref={areaDropdownRef}>
              <button
                type="button"
                className="map-estado-dropdown-btn"
                onClick={() => {
                  setAreaDropdownOpen((open) => !open);
                  setEstadoDropdownOpen(false);
                  setSanitarioDropdownOpen(false);
                }}
                title="Filtra los centros por área sanitaria"
              >
                <span>Área sanitaria: <strong>{areaOptions.find((o) => o.key === areaFilter)?.label || 'Todas'}</strong></span>
                <ChevronDown size={13} className={areaDropdownOpen ? 'rotated' : ''} />
              </button>
              {areaDropdownOpen && (
                <div className="map-estado-dropdown-menu">
                  {areaOptions.map((option) => (
                    <button
                      key={option.key}
                      type="button"
                      className={`map-estado-dropdown-option${areaFilter === option.key ? ' active' : ''}`}
                      onClick={() => { setAreaFilter(option.key); setAreaDropdownOpen(false); }}
                    >
                      {option.label}
                      <span className="map-estado-dropdown-count">{option.count.toLocaleString('es-CL')}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {!loading && selectedTenantDb && (
            <div className="map-estado-dropdown" ref={estadoDropdownRef}>
              <button
                type="button"
                className="map-estado-dropdown-btn"
                onClick={() => {
                  setEstadoDropdownOpen((o) => !o);
                  setAreaDropdownOpen(false);
                  setSanitarioDropdownOpen(false);
                }}
              >
                <span>Estado concesión: <strong>{ESTADO_CONCESION_OPTIONS.find((o) => o.key === estadoFilter)?.label || 'Todas'}</strong></span>
                <ChevronDown size={13} className={estadoDropdownOpen ? 'rotated' : ''} />
              </button>
              {estadoDropdownOpen && (
                <div className="map-estado-dropdown-menu">
                  {ESTADO_CONCESION_OPTIONS.filter((o) => o.key === 'all' || estadoCounts[o.key] > 0).map((option) => (
                    <button
                      key={option.key}
                      type="button"
                      className={`map-estado-dropdown-option${estadoFilter === option.key ? ' active' : ''}`}
                      onClick={() => { setEstadoFilter(option.key); setEstadoDropdownOpen(false); }}
                    >
                      {option.color && <span className="map-estado-dot" style={{ background: option.color }} />}
                      {option.label}
                      {option.key !== 'all' && (
                        <span className="map-estado-dropdown-count">{(estadoCounts[option.key] || 0).toLocaleString('es-CL')}</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {!loading && selectedTenantDb && (
            <div className="map-estado-dropdown map-sanitario-dropdown" ref={sanitarioDropdownRef}>
              <button
                type="button"
                className="map-estado-dropdown-btn"
                onClick={() => {
                  setSanitarioDropdownOpen((open) => !open);
                  setEstadoDropdownOpen(false);
                  setAreaDropdownOpen(false);
                }}
                title="Muestra solo concesiones cuya área sanitaria tiene presencia (VAM/VDM/VPM) en su último muestreo mrSAT"
              >
                <span>{SANITARIO_ANALYSIS_OPTIONS.find((o) => o.key === sanitarioFilter)?.capa30d ? 'Hallazgos' : 'Último muestreo'}: <strong>{SANITARIO_ANALYSIS_OPTIONS.find((o) => o.key === sanitarioFilter)?.label || 'Todos'}</strong></span>
                <ChevronDown size={13} className={sanitarioDropdownOpen ? 'rotated' : ''} />
              </button>
              {sanitarioDropdownOpen && (
                <div className="map-estado-dropdown-menu">
                  {SANITARIO_ANALYSIS_OPTIONS.map((option) => (
                    <Fragment key={option.key}>
                    {option.key === 'H30_VDM' && (
                      <div className="map-sanitario-dropdown-note" title="Página oficial mrSAT (mr_20/mrmrst01): publica hallazgos de los últimos 30 días sin fecha de muestreo, por eso no se usa para el último muestreo.">
                        Hallazgos oficiales 30 días · sin fecha
                      </div>
                    )}
                    <button
                      type="button"
                      className={`map-estado-dropdown-option${sanitarioFilter === option.key ? ' active' : ''}`}
                      onClick={() => { setSanitarioFilter(option.key); setSanitarioDropdownOpen(false); }}
                    >
                      {option.key !== 'all' && <span className={`map-sanitario-analysis-dot${option.capa30d ? ' map-sanitario-analysis-dot--30d' : ''}`}>{option.grupo || option.label}</span>}
                      {option.key === 'all' ? 'Todos los análisis' : option.capa30d ? `Hallazgo ${option.grupo} (30 días)` : `Presencia de ${option.label}`}
                      {option.key !== 'all' && (
                        <span className="map-estado-dropdown-count">{(sanitarioCounts[option.key] || 0).toLocaleString('es-CL')}</span>
                      )}
                    </button>
                    </Fragment>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="map-toolbar-right">
          <button
            type="button"
            className={`map-harvest-toggle-btn${concessionFilter === 'harvest' ? ' active' : ''}`}
            onClick={() => setConcessionFilter((f) => (f === 'harvest' ? 'all' : 'harvest'))}
          >
            {concessionFilter === 'harvest' ? 'Todas' : 'En cosecha'}
            {concessionFilter === 'all' && harvestCount > 0 && <span className="map-harvest-badge">{harvestCount}</span>}
          </button>

          <div className="map-density-group">
            <span className="map-density-label">Etiquetas</span>
            <div className="mx-toggle-group">
              {Object.entries(LABEL_CONFIG).map(([id, cfg]) => (
                <button
                  key={id}
                  className={`mx-toggle-btn ${labelLevel === id ? 'active' : ''}`}
                  onClick={() => setLabelLevel(id)}
                  title={`Etiquetas ${cfg.label.toLowerCase()}`}
                >
                  {cfg.label}
                </button>
              ))}
            </div>
          </div>

          <div className="map-action-group">
            <button
              className={`mx-btn-icon ${showReferenceLayer ? 'map-btn-active' : ''}`}
              onClick={() => setShowReferenceLayer((v) => !v)}
              title={showReferenceLayer ? 'Ocultar comunas y localidades' : 'Mostrar comunas y localidades'}
            >
              <Layers size={16} />
            </button>
            <button
              className={`mx-btn-icon ${isMeasuring ? 'map-btn-active' : ''}`}
              onClick={handleToggleMeasure}
              title="Medir distancia"
            >
              <Ruler size={16} />
            </button>
            {measurePoints.length > 0 && (
              <button
                className="mx-btn-icon"
                onClick={() => setMeasurePoints([])}
                title="Limpiar medición"
              >
                <Trash2 size={15} />
              </button>
            )}
            <button
              className="mx-btn-icon"
              onClick={handleToggleFullscreen}
              title={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
            >
              {isFullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
            </button>
          </div>
        </div>
      </div>

      {isMeasuring && (
        <div className="map-measure-banner">
          <Ruler size={13} />
          <span>Modo medición — haz clic en el mapa para trazar puntos</span>
          {measurePoints.length > 1 && (
            <strong className="map-measure-total">{formatMeters(measuredDistance)}</strong>
          )}
          <button type="button" className="map-measure-exit" onClick={handleToggleMeasure}>
            <X size={13} /> Salir
          </button>
        </div>
      )}

      <div className="map-frame">
        {!selectedTenantDb ? (
          <div className="mx-loading-placeholder">
            <p>Selecciona una empresa para ver el mapa de centros.</p>
          </div>
        ) : loading ? (
          <div className="mx-loading-placeholder">
            <div className="mx-spinner"></div>
            <p>Preparando cartografía...</p>
          </div>
        ) : (
          <MapContainer
            center={centerPosition}
            zoom={zoom}
            preferCanvas
            scrollWheelZoom
            style={{
              height: isFullscreen ? '100%' : 'calc(100vh - 160px)',
              minHeight: '400px',
              width: '100%',
              borderRadius: isFullscreen ? '0' : '12px',
              background: '#0f172a',
            }}
            ref={setMapInstance}
          >
            <TileLayer attribution="Tiles &copy; Esri" url={SATELLITE_LAYER} maxZoom={18} />
            {showReferenceLayer && (
              <TileLayer attribution="Tiles &copy; Esri" url={REFERENCE_LAYER} maxZoom={18} />
            )}
            <InvalidateSize trigger={isFullscreen} />
            <MapViewportHandler onViewportChange={handleViewportChange} setZoom={setZoom} />
            <MeasureLayer enabled={isMeasuring} points={measurePoints} onAddPoint={handleAddMeasurePoint} />

            {mapCentros.map((centro) => {
              const isHarvestActive = harvestKeys.codes.has(centro.codeNorm)
                || harvestKeys.providers.has(centro.proveedorNorm);
              const color = getPolygonColor(centro, isHarvestActive);

              const sharedProps = {
                key: centro._id,
                centro,
                color,
                isHarvestActive,
                isFocused: focusedCentroCode === centro.codeNorm,
                isMeasuring,
                onSelect: handleSelectCentro,
                onMeasurePoint: handleAddMeasurePoint,
              };

              return centro.coordsPositions.length >= 3 ? (
                <CentroPolygon
                  {...sharedProps}
                  labelLevel={labelLevel}
                  zoom={zoom}
                />
              ) : (
                <CentroPoint {...sharedProps} />
              );
            })}
          </MapContainer>
        )}

        <div className="map-legend">
          <span className="map-legend-item">
            <span className="map-legend-dot" style={{ background: CONCESSION_COLOR }}></span>
            Abierta
          </span>
          <span className="map-legend-item">
            <span className="map-legend-dot" style={{ background: HARVEST_COLOR }}></span>
            En cosecha
          </span>
          <span className="map-legend-item">
            <span className="map-legend-dot" style={{ background: INACTIVE_COLOR }}></span>
            Inactiva
          </span>
          <span className="map-legend-item">
            <span className="map-legend-dot" style={{ background: CLOSED_COLOR }}></span>
            Eliminada
          </span>
          {focusedCentroCode && (
            <span className="map-legend-item">
              <span className="map-legend-dot" style={{ background: '#38bdf8' }}></span>
              Seleccionado
            </span>
          )}
        </div>
      </div>

      {selectedCentro && (
        <>
          <div className="map-panel-backdrop" onClick={() => setSelectedCentro(null)} />
          <div className="map-detail-panel">
            <div className="map-panel-header">
              <div className="map-panel-title">
                <div className="map-panel-code">{selectedCentro.code}</div>
                <div className="map-panel-provider">{selectedCentro.proveedor}</div>
                <span className={`mx-badge mx-badge-${
                  selectedCentro.estadoAreaSernapesca === 'Abierta' ? 'success' :
                  selectedCentro.estadoAreaSernapesca === 'Inactiva' ? 'purple' :
                  selectedCentro.estadoAreaSernapesca === 'Eliminada' ? 'danger' : 'muted'
                }`} style={{ marginTop: '4px', display: 'inline-flex' }}>
                  {selectedCentro.estadoAreaSernapesca || 'Desconocido'}
                </span>
              </div>
              <button type="button" className="mx-btn-icon" onClick={() => setSelectedCentro(null)}>
                <X size={18} />
              </button>
            </div>
            <div className="map-panel-body">
              <div className="map-panel-section">
                <div className="map-panel-row">
                  <span className="map-panel-label">Código</span>
                  <span className="map-panel-value"><code className="ct-code">{selectedCentro.code || '—'}</code></span>
                </div>
                <div className="map-panel-row">
                  <span className="map-panel-label">Proveedor</span>
                  <span className="map-panel-value">{selectedCentro.proveedor || '—'}</span>
                </div>
                <div className="map-panel-row">
                  <span className="map-panel-label">Comuna</span>
                  <span className="map-panel-value">{selectedCentro.comuna || '—'}</span>
                </div>
                <div className="map-panel-row">
                  <span className="map-panel-label">Región</span>
                  <span className="map-panel-value">{selectedCentro.region || '—'}</span>
                </div>
              </div>
              <div className="map-panel-divider" />
              <div className="map-panel-section">
                <div className="map-panel-row">
                  <span className="map-panel-label">Área PSMB</span>
                  <span className="map-panel-value">{selectedCentro.areaPSMB || '—'}</span>
                </div>
                <div className="map-panel-row">
                  <span className="map-panel-label">Código área</span>
                  <span className="map-panel-value">{selectedCentro.codigoArea || '—'}</span>
                </div>
                <div className="map-panel-row">
                  <span className="map-panel-label">Estado Sanitario</span>
                  {(() => {
                    const sanitario = selectedCentro.sanitario;
                    const estado = sanitario?.estado || 'gris';
                    if (!sanitario || estado === 'gris') {
                      return <span className="mx-badge mx-badge-muted">Sin muestreo sanitario</span>;
                    }
                    if (estado === 'verde') {
                      return <span className="mx-badge mx-badge-success">OK</span>;
                    }
                    const detalle = sanitario.detalle || [];
                    if (detalle.length) {
                      return (
                        <span className={`mx-badge ${SANITARIO_STATUS_CONFIG[estado]?.badge || 'mx-badge-warning'}`} title={detalle.map(d => `${d.tipoAnalisis}: ${d.glosaResultado || d.agenteCausal || 'Positivo'}`).join(' · ')}>
                          {detalle.map(d => d.glosaResultado || d.tipoAnalisis || d.agenteCausal || 'Positivo').join(' · ')}
                        </span>
                      );
                    }
                    return (
                      <span className={`mx-badge ${SANITARIO_STATUS_CONFIG[estado]?.badge || 'mx-badge-muted'}`}>
                        {SANITARIO_STATUS_CONFIG[estado]?.label || 'Sin datos'}
                      </span>
                    );
                  })()}
                </div>
                {(selectedCentro.hallazgos30d?.areas || []).map((area) => (
                  <div className="map-panel-row" key={`h30-${area.areaPSMB}`}>
                    <span className="map-panel-label" title="Hallazgos oficiales mrSAT de los últimos 30 días; la página no publica la fecha de cada muestreo.">
                      Hallazgos 30 días (sin fecha) · {area.areaPSMB}
                    </span>
                    <span className="map-panel-value">
                      {(area.hallazgos || []).map((h) => `${h.grupoToxina} ${h.tipoAnalisis}: ${h.glosa}`).join(' · ')}
                    </span>
                  </div>
                ))}
                {(selectedCentro.sanitario?.areas || []).map((area) => {
                  const grupos = Object.entries(area.ultimoMuestreo?.grupos || {});
                  if (!grupos.length) return null;
                  return (
                    <div className="map-panel-row" key={`ultimo-${area.areaPSMB}`}>
                      <span className="map-panel-label">Último muestreo · {area.areaPSMB}</span>
                      <span className="map-panel-value">
                        {grupos.map(([grupo, info]) => (
                          `${grupo} ${formatSanitarioDate(info.fecha)}: ${info.presencia ? (info.glosa || 'Detectado') : 'Sin presencia'}`
                        )).join(' · ')}
                      </span>
                    </div>
                  );
                })}
              </div>
              <div className="map-panel-divider" />
              <div className="map-panel-section">
                <div className="map-panel-row">
                  <span className="map-panel-label">Hectáreas</span>
                  <span className="map-panel-value">{selectedCentro.hectareas != null ? `${selectedCentro.hectareas} ha` : '—'}</span>
                </div>
                <div className="map-panel-row">
                  <span className="map-panel-label">Tons máx</span>
                  <span className="map-panel-value">{selectedCentro.tonsMax != null ? `${selectedCentro.tonsMax} t` : '—'}</span>
                </div>
                <div className="map-panel-row">
                  <span className="map-panel-label">Grupo especie</span>
                  <span className="map-panel-value">{selectedCentro.grupoEspecie || '—'}</span>
                </div>
                {selectedCentro.nroPermiso && (
                  <div className="map-panel-row">
                    <span className="map-panel-label">Nro permiso</span>
                    <span className="map-panel-value">{selectedCentro.nroPermiso}</span>
                  </div>
                )}
              </div>
              {(selectedCentro.especies?.length > 0 || selectedCentro.grupoEspecie) && (
                <>
                  <div className="map-panel-divider" />
                  <div className="map-panel-section">
                    <div className="map-panel-label" style={{ marginBottom: '6px' }}>Especies autorizadas</div>
                    <div className="map-panel-badges">
                      {(selectedCentro.especies || [selectedCentro.grupoEspecie]).filter(Boolean).map((especie) => (
                        <span key={especie} className="mx-badge mx-badge-info">{especie}</span>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </div>
            <div className="map-panel-footer">
              <button
                type="button"
                className="mx-btn mx-btn-outline"
                style={{ flex: 1 }}
                onClick={() => {
                  setSelectedCentro(null);
                  navigate(`/centros/directorio?proveedor=${encodeURIComponent(selectedCentro.proveedorKey || selectedCentro.proveedor || '')}`);
                }}
              >
                Ver en Directorio
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
