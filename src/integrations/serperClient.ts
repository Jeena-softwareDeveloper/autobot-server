import { env } from '../config/env.js';
import { requestJson } from './httpClient.js';

export interface DiscoveredPlaceLead {
  contactName: string;
  companyName: string;
  contactPhone: string;
  city: string;
  address?: string;
}

interface SerperPlaceItem {
  title?: string;
  address?: string;
  phoneNumber?: string;
}

interface SerperPlacesResponse {
  places?: SerperPlaceItem[];
}

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;

export function normalizeIndianPhoneE164(rawPhone: string | undefined | null): string | null {
  if (!rawPhone) {
    return null;
  }

  let digits = rawPhone.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  if (!INDIAN_MOBILE_REGEX.test(digits)) {
    return null;
  }

  return `+91${digits}`;
}

export async function searchPlaces(
  category: string,
  city: string,
  limit = 20
): Promise<DiscoveredPlaceLead[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 50);

  const response = await requestJson<SerperPlacesResponse>('https://google.serper.dev/places', {
    method: 'POST',
    headers: {
      'X-API-KEY': env.SERPER_API_KEY
    },
    body: {
      q: `${category} in ${city}`,
      gl: 'in',
      num: safeLimit
    },
    timeoutMs: 15000
  });

  const places = response.places ?? [];
  const results: DiscoveredPlaceLead[] = [];
  const seenPhones = new Set<string>();

  for (const place of places) {
    const title = place.title?.trim();
    const normalizedPhone = normalizeIndianPhoneE164(place.phoneNumber);
    if (!title || !normalizedPhone || seenPhones.has(normalizedPhone)) {
      continue;
    }

    seenPhones.add(normalizedPhone);
    results.push({
      contactName: title,
      companyName: title,
      contactPhone: normalizedPhone,
      city,
      address: place.address?.trim()
    });
  }

  return results;
}
