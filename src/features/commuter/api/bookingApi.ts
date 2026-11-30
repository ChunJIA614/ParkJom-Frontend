import { parseTimestamp } from '@/lib/dateTime';
import { apiRequest, authorizationHeaders, readApiError } from '@/services/apiClient';
import type { Booking, ParkingSpot } from '../types';

export interface BookingAvailabilityTimeRange {
  from: string;
  to: string;
}

export interface BookingAvailabilityDate {
  date: string;
  timeRanges: BookingAvailabilityTimeRange[];
}

export interface BookingAvailabilityResponse {
  code: number;
  success: boolean;
  message: string;
  parkingSpotId: number;
  month: string;
  timeZone: string;
  minimumBookingDate: string;
  totalAvailableDates: number;
  availableDates: BookingAvailabilityDate[];
}

export interface CreateBookingQuoteRequest {
  startDate: string;
  endDate: string;
}

export interface BookingQuote {
  quoteId: string;
  parkingSpotId: number;
  startDate: string;
  endDate: string;
  bookedDays: number;
  rateType: string;
  ratePerDay: number;
  rentalSubtotal: number;
  expiresAt: string;
  platformFee: number;
  platformCommissionRate?: number;
  ownerPayoutAmount?: number;
  renterTotal: number;
}

export interface ConfirmedBooking {
  bookingId: number;
  bookingReference: string;
  quoteId: string;
  parkingSpotId: number;
  vehicleId: number;
  startDate: string;
  endDate: string;
  bookedDays: number;
  bookingStatus: string;
  createdAt: string;
}

export interface BookingQuoteResponse {
  code: number;
  success: boolean;
  message: string;
  data: BookingQuote;
}

export interface ConfirmBookingResponse {
  code: number;
  success: boolean;
  message: string;
  data: ConfirmedBooking;
}

type BookingAvailabilityWireDate = {
  date?: string;
  Date?: string;
  timeRanges?: BookingAvailabilityTimeRange[];
  TimeRanges?: BookingAvailabilityTimeRange[];
};

type BookingAvailabilityWireResponse = {
  code?: number;
  Code?: number;
  success?: boolean;
  Success?: boolean;
  message?: string;
  Message?: string;
  parkingSpotId?: number;
  ParkingSpotId?: number;
  month?: string;
  Month?: string;
  timeZone?: string;
  TimeZone?: string;
  minimumBookingDate?: string;
  MinimumBookingDate?: string;
  totalAvailableDates?: number;
  TotalAvailableDates?: number;
  availableDates?: BookingAvailabilityWireDate[];
  AvailableDates?: BookingAvailabilityWireDate[];
};

type WireResponse<T> = {
  code?: number;
  Code?: number;
  success?: boolean;
  Success?: boolean;
  message?: string;
  Message?: string;
  data?: T;
  Data?: T;
};

function readEnvelope<T>(payload: WireResponse<T>, status: number) {
  return {
    code: payload.code ?? payload.Code ?? status,
    success: payload.success ?? payload.Success ?? false,
    message: payload.message ?? payload.Message ?? '',
    data: payload.data ?? payload.Data,
  };
}

function normalizeBookingAvailabilityDate(
  value: BookingAvailabilityWireDate,
): BookingAvailabilityDate | null {
  const date = value.date ?? value.Date;
  const timeRanges = value.timeRanges ?? value.TimeRanges;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Array.isArray(timeRanges)) return null;

  return {
    date,
    timeRanges: timeRanges.flatMap((range) => {
      if (!range || typeof range !== 'object') return [];
      const from = range.from;
      const to = range.to;
      return typeof from === 'string' && typeof to === 'string' ? [{ from, to }] : [];
    }),
  };
}

export async function getBookingAvailability(
  token: string | undefined | null,
  parkingSpotId: number,
  month: string,
  signal?: AbortSignal,
): Promise<BookingAvailabilityResponse> {
  const query = new URLSearchParams({ month });
  const response = await apiRequest(
    `/public/parking/${encodeURIComponent(String(parkingSpotId))}/booking-availability?${query.toString()}`,
    {
      method: 'GET',
      headers: token ? authorizationHeaders(token) : { Accept: 'application/json' },
      signal,
    },
  );

  if (!response.ok) {
    throw new Error(await readApiError(response, 'Unable to load booking availability.'));
  }

  const payload = await response.json().catch(() => null) as BookingAvailabilityWireResponse | null;
  if (!payload) throw new Error('The booking availability service returned an unreadable response.');

  const wireAvailableDates = payload.availableDates ?? payload.AvailableDates;
  if (!Array.isArray(wireAvailableDates)) {
    throw new Error('The booking availability service returned an unreadable date list.');
  }

  const availableDates = wireAvailableDates
    .flatMap((value) => value ? [normalizeBookingAvailabilityDate(value)] : [])
    .filter((value): value is BookingAvailabilityDate => value !== null);
  const result: BookingAvailabilityResponse = {
    code: payload.code ?? payload.Code ?? response.status,
    success: payload.success ?? payload.Success ?? false,
    message: payload.message ?? payload.Message ?? '',
    parkingSpotId: payload.parkingSpotId ?? payload.ParkingSpotId ?? parkingSpotId,
    month: payload.month ?? payload.Month ?? month,
    timeZone: payload.timeZone ?? payload.TimeZone ?? 'Asia/Kuala_Lumpur',
    minimumBookingDate: payload.minimumBookingDate ?? payload.MinimumBookingDate ?? '',
    totalAvailableDates: payload.totalAvailableDates ?? payload.TotalAvailableDates ?? availableDates.length,
    availableDates,
  };

  if (!result.success) {
    throw new Error(result.message || 'Unable to load booking availability.');
  }

  return result;
}

async function readBookingResponse<T>(
  response: Response,
  fallback: string,
  unreadable: string,
): Promise<{ code: number; success: boolean; message: string; data: T }> {
  if (!response.ok) throw new Error(await readApiError(response, fallback));

  const payload = await response.json().catch(() => null) as WireResponse<T> | null;
  if (!payload) throw new Error(unreadable);

  const result = readEnvelope(payload, response.status);
  if (!result.success) throw new Error(result.message || fallback);
  if (!result.data) throw new Error(unreadable);

  return result as { code: number; success: boolean; message: string; data: T };
}

export async function createBookingQuote(
  token: string,
  parkingSpotId: number,
  dates: CreateBookingQuoteRequest,
): Promise<BookingQuoteResponse> {
  const response = await apiRequest(
    `/public/parking/${encodeURIComponent(String(parkingSpotId))}/booking-quotes`,
    {
      method: 'POST',
      headers: authorizationHeaders(token, 'application/json'),
      body: JSON.stringify(dates),
    },
  );

  return readBookingResponse<BookingQuote>(
    response,
    'Unable to create a booking quote.',
    'The booking service returned an unreadable quote.',
  );
}

export async function confirmBooking(
  token: string,
  quoteId: string,
  vehicleId: number,
  idempotencyKey: string,
): Promise<ConfirmBookingResponse> {
  const response = await apiRequest('/commuter/bookings/confirm', {
    method: 'POST',
    headers: {
      ...authorizationHeaders(token, 'application/json'),
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({ quoteId, vehicleId }),
  });

  return readBookingResponse<ConfirmedBooking>(
    response,
    'Unable to confirm this booking.',
    'The booking service returned an unreadable confirmation.',
  );
}

export async function cancelBooking(
  token: string,
  payload: { bookingId: number; cancellationReason: string },
): Promise<{ code: number; success: boolean; message: string; data?: unknown }> {
  const response = await apiRequest('/commuter/bookings/cancel', {
    method: 'POST',
    headers: authorizationHeaders(token, 'application/json'),
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(await readApiError(response, 'Unable to cancel this booking.'));
  }

  const result = (await response.json().catch(() => null)) as {
    code: number;
    success: boolean;
    message: string;
    data?: unknown;
  } | null;

  if (!result || !result.success) {
    throw new Error(result?.message || 'Unable to cancel this booking.');
  }

  return result;
}

export interface ActiveBookingSpotWire {
  parkingSpotId: number;
  parkingLabel?: string | null;
  propertyId: number;
  propertyName?: string | null;
  address?: string | null;
  latitude: number;
  longitude: number;
  stationName?: string | null;
  distanceToStation: number;
  timeToStationInMinutes: number;
  availabilityStatus?: string | null;
  monthlyRate?: number | null;
  dailyRate?: number | null;
  primaryImageUrl?: string | null;
  ownerName?: string | null;
}

export interface ActiveBookingData {
  bookingId: number;
  bookingReference: string;
  startTime: string;
  endTime: string;
  vehiclePlate: string;
  status: string;
  totalPaid: number;
  bookedDays?: number;
  ratePerDay?: number;
  rentalSubtotal?: number;
  platformFee?: number;
  platformCommissionRate?: number;
  ownerPayoutAmount?: number;
  createdAt?: string;
  checkedInAt?: string | null;
  actualExitAt?: string | null;
  hasOpenedBollard?: boolean;
  canCancel?: boolean;
  spot: ActiveBookingSpotWire;
}

export interface ActiveBookingResponse {
  code: number;
  success: boolean;
  message: string;
  data: ActiveBookingData | null;
  upcomingBookings?: ActiveBookingData[];
}

export interface BookingIsCompleteData {
  bookingId: number;
  bookingReference: string;
  bookingStatus: string;
  checkedLocalDate: string;
  lastAvailableDate: string;
  isLastDay: boolean;
  isComplete: boolean;
  canReview: boolean;
}

export function evaluateBookingCancellationEligibility(booking: Pick<Booking, 'status' | 'createdAt' | 'hasOpenedBollard' | 'checkedInAt' | 'canCancel'>): {
  canCancel: boolean;
  reason: string | null;
} {
  const hasOpenedBollard = Boolean(
    booking.hasOpenedBollard ||
      booking.checkedInAt ||
      booking.status === 'Active',
  );
  if (hasOpenedBollard) {
    return {
      canCancel: false,
      reason: 'Cancellation is unavailable because the parking bollard has already been unlocked.',
    };
  }

  if (booking.status === 'Completed') {
    return {
      canCancel: false,
      reason: 'Completed bookings cannot be cancelled.',
    };
  }

  if (booking.createdAt) {
    const createdMs = parseTimestamp(booking.createdAt).getTime();
    if (!Number.isNaN(createdMs)) {
      const hoursElapsed = (Date.now() - createdMs) / (1000 * 60 * 60);
      if (hoursElapsed > 24) {
        return {
          canCancel: false,
          reason: 'Cancellation is only available within 24 hours of booking creation.',
        };
      }
    }
  }

  if (booking.canCancel === false) {
    return {
      canCancel: false,
      reason: 'Cancellation is only available within 24 hours of booking if the bollard has never been opened.',
    };
  }

  return { canCancel: true, reason: null };
}

export function normalizeActiveBooking(data: ActiveBookingData): Booking {
  const spot: ParkingSpot = {
    id: String(data.spot.parkingSpotId),
    parkingSpotId: data.spot.parkingSpotId,
    parkingLabel: data.spot.parkingLabel || 'Bay',
    propertyId: data.spot.propertyId,
    propertyName: data.spot.propertyName || 'Parking Spot',
    address: data.spot.address || '',
    latitude: data.spot.latitude,
    longitude: data.spot.longitude,
    lat: data.spot.latitude,
    lng: data.spot.longitude,
    stationName: data.spot.stationName || '',
    station: data.spot.stationName || '',
    distanceToStation: data.spot.distanceToStation,
    distance: data.spot.distanceToStation,
    timeToStationInMinutes: data.spot.timeToStationInMinutes,
    availabilityStatus: data.spot.availabilityStatus || 'Available',
    available: true,
    monthlyRate: data.spot.monthlyRate ?? 0,
    dailyRate: data.spot.dailyRate ?? null,
    pricePerHour: data.spot.dailyRate ? Number((data.spot.dailyRate / 24).toFixed(2)) : 2.5,
    primaryImageUrl: data.spot.primaryImageUrl ?? null,
    name: `${data.spot.propertyName || 'Parking Spot'} - Bay ${data.spot.parkingLabel || ''}`.trim(),
    type: 'Condo Bay',
    owner: data.spot.ownerName || 'Property Owner',
  };

  return {
    id: `booking-${data.bookingId}`,
    bookingId: data.bookingId,
    bookingReference: data.bookingReference,
    spot,
    startTime: parseTimestamp(data.startTime),
    endTime: parseTimestamp(data.endTime),
    vehiclePlate: data.vehiclePlate,
    status: data.status === 'Completed' ? 'Completed' : data.status === 'Confirmed' ? 'Upcoming' : 'Active',
    totalPaid: data.totalPaid,
    bookedDays: data.bookedDays,
    ratePerDay: data.ratePerDay,
    rentalSubtotal: data.rentalSubtotal,
    platformFee: data.platformFee,
    platformCommissionRate: data.platformCommissionRate,
    ownerPayoutAmount: data.ownerPayoutAmount,
    createdAt: data.createdAt,
    checkedInAt: data.checkedInAt ?? null,
    actualExitAt: data.actualExitAt ?? null,
    hasOpenedBollard: data.hasOpenedBollard ?? Boolean(data.checkedInAt || data.status === 'Active'),
    canCancel: data.canCancel,
  };
}

export async function getBookingIsLastDay(
  token: string,
  bookingNumber: number | string,
  signal?: AbortSignal,
): Promise<BookingIsCompleteData> {
  const response = await apiRequest(
    `/booking/${encodeURIComponent(String(bookingNumber))}/isComplete`,
    {
      method: 'GET',
      headers: authorizationHeaders(token),
      signal,
    },
  );

  if (!response.ok) {
    throw new Error(await readApiError(response, 'Unable to verify booking completion status.'));
  }

  const payload = (await response.json().catch(() => null)) as WireResponse<Record<string, any>> | null;
  if (!payload) {
    throw new Error('The booking completion service returned an unreadable response.');
  }

  const raw = payload.data ?? payload.Data ?? {};
  const isLastDay = Boolean(raw.isLastDay ?? raw.IsLastDay);
  const bookingStatus = String(raw.bookingStatus ?? raw.BookingStatus ?? '');
  const isComplete = Boolean(raw.isComplete ?? raw.IsComplete ?? (bookingStatus === 'Completed' || isLastDay));

  return {
    bookingId: Number(raw.bookingId ?? raw.BookingId ?? bookingNumber),
    bookingReference: String(raw.bookingReference ?? raw.BookingReference ?? ''),
    bookingStatus,
    checkedLocalDate: String(raw.checkedLocalDate ?? raw.CheckedLocalDate ?? ''),
    lastAvailableDate: String(raw.lastAvailableDate ?? raw.LastAvailableDate ?? ''),
    isLastDay,
    isComplete,
    canReview: Boolean(raw.canReview ?? raw.CanReview),
  };
}

export interface ActiveBookingResult {
  current: ActiveBookingData | null;
  upcoming: ActiveBookingData[];
}

export async function getActiveBooking(
  token: string,
  signal?: AbortSignal,
): Promise<ActiveBookingResult> {
  const response = await apiRequest('/commuter/bookings/active', {
    method: 'GET',
    headers: authorizationHeaders(token),
    signal,
  });

  if (!response.ok) {
    if (response.status === 404) return { current: null, upcoming: [] };
    throw new Error(await readApiError(response, 'Unable to load active reservation.'));
  }

  const payload = (await response.json().catch(() => null)) as ActiveBookingResponse | null;
  return { current: payload?.data ?? null, upcoming: payload?.upcomingBookings ?? [] };
}
