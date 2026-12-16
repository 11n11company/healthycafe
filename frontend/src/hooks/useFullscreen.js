import { useState, useEffect, useCallback } from 'react';

const PSEUDO_FS_EVENT = 'healthycafe-pseudo-fullscreen-change';
const PSEUDO_FS_CLASS = 'app-pseudo-fullscreen';

let pseudoFullscreenActive = false;

function getNativeFullscreenElement(doc) {
  if (!doc) return null;
  return (
    doc.fullscreenElement ||
    doc.webkitFullscreenElement ||
    doc.mozFullScreenElement ||
    doc.msFullscreenElement ||
    null
  );
}

function setPseudoFullscreen(nextState) {
  if (typeof document === 'undefined') return;
  pseudoFullscreenActive = Boolean(nextState);
  const root = document.documentElement;
  const body = document.body;
  if (pseudoFullscreenActive) {
    root.classList.add(PSEUDO_FS_CLASS);
    body?.classList.add(PSEUDO_FS_CLASS);
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo(0, 0);
    }
  } else {
    root.classList.remove(PSEUDO_FS_CLASS);
    body?.classList.remove(PSEUDO_FS_CLASS);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PSEUDO_FS_EVENT, { detail: { active: pseudoFullscreenActive } }));
  }
}

/**
 * useFullscreen Hook
 * Uses the native HTML5 Fullscreen API where supported and automatically falls back
 * to a viewport-locked, safe-area-aware CSS fullscreen mode on iOS Safari / iPhone
 * and constrained mobile browsers where Element.requestFullscreen() is unavailable.
 */
export function useFullscreen() {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isNativeSupported, setIsNativeSupported] = useState(false);

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const nativeCapable = Boolean(
      (document.fullscreenEnabled && document.documentElement?.requestFullscreen) ||
      (document.webkitFullscreenEnabled && document.documentElement?.webkitRequestFullscreen) ||
      (document.mozFullScreenEnabled && document.documentElement?.mozRequestFullScreen) ||
      (document.msFullscreenEnabled && document.documentElement?.msRequestFullscreen)
    );
    setIsNativeSupported(nativeCapable);

    const syncFullscreenState = () => {
      const nativeActive = Boolean(getNativeFullscreenElement(document));
      setIsFullscreen(nativeActive || pseudoFullscreenActive);
    };

    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && pseudoFullscreenActive) {
        setPseudoFullscreen(false);
      }
    };

    const handleViewportChange = () => {
      if (pseudoFullscreenActive && typeof window !== 'undefined') {
        document.documentElement.style.setProperty('--app-dvh', `${window.innerHeight}px`);
      } else if (typeof document !== 'undefined') {
        document.documentElement.style.removeProperty('--app-dvh');
      }
    };

    syncFullscreenState();
    handleViewportChange();

    document.addEventListener('fullscreenchange', syncFullscreenState);
    document.addEventListener('webkitfullscreenchange', syncFullscreenState);
    document.addEventListener('mozfullscreenchange', syncFullscreenState);
    document.addEventListener('MSFullscreenChange', syncFullscreenState);
    window.addEventListener(PSEUDO_FS_EVENT, syncFullscreenState);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('orientationchange', handleViewportChange);

    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreenState);
      document.removeEventListener('webkitfullscreenchange', syncFullscreenState);
      document.removeEventListener('mozfullscreenchange', syncFullscreenState);
      document.removeEventListener('MSFullscreenChange', syncFullscreenState);
      window.removeEventListener(PSEUDO_FS_EVENT, syncFullscreenState);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('orientationchange', handleViewportChange);
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    if (typeof document === 'undefined') return;

    const doc = document;
    const docEl = doc.documentElement;
    const nativeEl = getNativeFullscreenElement(doc);

    // 1. Exit if currently in native or CSS fallback fullscreen
    if (nativeEl) {
      try {
        if (doc.exitFullscreen) await doc.exitFullscreen();
        else if (doc.webkitExitFullscreen) await doc.webkitExitFullscreen();
        else if (doc.mozCancelFullScreen) await doc.mozCancelFullScreen();
        else if (doc.msExitFullscreen) await doc.msExitFullscreen();
      } catch {
        // Ignore browser exit errors
      }
      if (pseudoFullscreenActive) setPseudoFullscreen(false);
      return;
    }

    if (pseudoFullscreenActive) {
      setPseudoFullscreen(false);
      return;
    }

    // 2. Attempt native Fullscreen API first; fall back to CSS fullscreen for iOS Safari / mobile webviews
    const canTryNative = Boolean(
      (doc.fullscreenEnabled && docEl.requestFullscreen) ||
      (doc.webkitFullscreenEnabled && docEl.webkitRequestFullscreen) ||
      (doc.mozFullScreenEnabled && docEl.mozRequestFullScreen) ||
      (doc.msFullscreenEnabled && docEl.msRequestFullscreen)
    );

    if (canTryNative) {
      try {
        if (docEl.requestFullscreen) {
          await docEl.requestFullscreen();
        } else if (docEl.webkitRequestFullscreen) {
          await docEl.webkitRequestFullscreen();
        } else if (docEl.mozRequestFullScreen) {
          await docEl.mozRequestFullScreen();
        } else if (docEl.msRequestFullscreen) {
          await docEl.msRequestFullscreen();
        }
        if (getNativeFullscreenElement(doc)) {
          return;
        }
      } catch {
        // Native requestFullscreen rejected (e.g., iOS Safari or browser policy) -> fall through to CSS fallback
      }
    }

    setPseudoFullscreen(true);
  }, []);

  // Fullscreen control is always supported across desktop, Android, and iOS (via CSS fallback)
  return { isFullscreen, toggleFullscreen, isSupported: true, isNativeSupported };
}
