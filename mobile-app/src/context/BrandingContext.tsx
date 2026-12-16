import React, { createContext, useContext, useEffect, useState } from 'react';
import type { ImageSourcePropType } from 'react-native';
import { fetchBranding } from '../services/brandingService';
import { FALLBACK_EXAM_NAME } from '../utils/constants';

const FALLBACK_LOGO = require('../assets/logos/logo-gtst.png') as ImageSourcePropType;

interface BrandingContextValue {
  examName: string;
  logoUrl: string | null;
  logoSource: ImageSourcePropType;
  loading: boolean;
}

const BrandingContext = createContext<BrandingContextValue>({
  examName: FALLBACK_EXAM_NAME,
  logoUrl: null,
  logoSource: FALLBACK_LOGO,
  loading: true,
});

export const BrandingProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [examName, setExamName] = useState<string>(FALLBACK_EXAM_NAME);
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetchBranding()
      .then((data) => {
        if (cancelled || !data?.branding) return;
        if (data.branding.examName) setExamName(data.branding.examName);
        if (data.branding.logoUrl) setLogoUrl(data.branding.logoUrl);
      })
      .catch(() => {
        // Keep bundled defaults cleanly.
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const logoSource: ImageSourcePropType = logoUrl ? { uri: logoUrl } : FALLBACK_LOGO;

  return (
    <BrandingContext.Provider value={{ examName, logoUrl, logoSource, loading }}>
      {children}
    </BrandingContext.Provider>
  );
};

export function useBranding() {
  return useContext(BrandingContext);
}

