import React, { useState, useEffect, useRef, useCallback } from 'react';
import { MultiColorIonoff } from '../../components/ui/MultiColorIonoff';
import { SplashContrastService, SplashContrastConfig } from '../services/splashContrastService';

// Declare YouTube IFrame API types
declare global {
  interface Window {
    YT: any;
    onYouTubeIframeAPIReady: () => void;
  }
}

interface SplashScreenProps {
  /**
   * YouTube video ID (e.g., 'dQw4w9WgXcQ' from 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
   * Or leave empty to use a placeholder video
   */
  videoId?: string;
  /**
   * Duration in milliseconds (default: 2000ms = 2 seconds)
   */
  duration?: number;
  /**
   * localStorage key to track if user has seen the splash (default: 'hasSeenIntro')
   */
  localStorageKey?: string;
  /**
   * Allow immediate dismissal on user interaction (default: true)
   * When true, any click, keypress, or touch will instantly dismiss the splash
   */
  dismissible?: boolean;
}

export const SplashScreen: React.FC<SplashScreenProps> = ({
  videoId,
  duration = 2000,
  localStorageKey = 'hasSeenIntro',
  dismissible = true,
}) => {
  console.log('🎬 SplashScreen: Component function called', { videoId, duration, localStorageKey });
  const [showSplash, setShowSplash] = useState(false);
  // Initialize showWelcomeScreen based on localStorage immediately
  const [showWelcomeScreen, setShowWelcomeScreen] = useState(() => {
    if (typeof window !== 'undefined') {
      const hasSeenIntro = localStorage.getItem(localStorageKey);
      // Explicitly check for null or empty string to ensure we show splash on first visit
      const shouldShow = hasSeenIntro !== 'true';
      console.log('SplashScreen: Initial state', { 
        hasSeenIntro, 
        shouldShow, 
        localStorageKey,
        isNull: hasSeenIntro === null,
        isEmpty: hasSeenIntro === '',
        isTrue: hasSeenIntro === 'true'
      });
      if (shouldShow) {
        console.log('✅ SplashScreen: Welcome screen SHOULD show (first visit)');
      } else {
        console.log('❌ SplashScreen: Welcome screen should NOT show (returning visitor)');
      }
      return shouldShow; // Show welcome screen if user hasn't seen intro
    }
    console.log('⚠️ SplashScreen: window is undefined');
    return false;
  });
  const [hasUserInteracted, setHasUserInteracted] = useState(false);
  const [isFading, setIsFading] = useState(false);
  const [randomStartTime, setRandomStartTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState<number | null>(null);
  const [isUnmuted, setIsUnmuted] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [hasUserInteractedWithWelcome, setHasUserInteractedWithWelcome] = useState(false);
  const [videoStage, setVideoStage] = useState<'none' | 'sideBySide'>('none');
  const [videoComparisonHalf, setVideoComparisonHalf] = useState<'first' | 'second' | 'tagline'>('first');
  const [modalFadingOut, setModalFadingOut] = useState(false);
  const [fadeState, setFadeState] = useState<'in' | 'out' | 'visible'>('in');
  
  // Splash contrast configuration from Firestore with fallback defaults
  const [splashConfig, setSplashConfig] = useState<SplashContrastConfig>({
    urlLeft: 'https://www.youtube.com/embed/J---aiyznGQ',
    urlRight: 'https://www.youtube.com/embed/8alxBofd_eQ',
    timeStartLeft: 2,
    timeStartRight: 6,
    durationLeft: 7,
    durationRight: 7,
    headingLeft: 'using chatgpt, gemini, or claude alone is like pawing at the ai piano',
    headingRight: 'time to unleash your chords',
    blockOneTime: 800, // Default: 800ms from login to modal animation end
    contrastRatio: 0.15, // Default: 15% opacity for inactive videos
    postVideoTagline: 'one you, many AIs, harmonized',
    postVideoTaglineDuration: 3000, // Default: 3 seconds
    ionoffSubtitle: '', // Default: no subtitle (empty = skipped)
    ionoffCallToAction: 'click anywhere to launch', // Default call to action
  });
  // Default to iframe for maximum autoplay reliability, switch to API if available
  const [useIframeFallback, setUseIframeFallback] = useState(true);
  const videoRef = useRef<HTMLIFrameElement>(null);
  const playerRef = useRef<any>(null);
  const fadeTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const hideTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const stopIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const countdownIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const showSplashRef = useRef(showSplash);
  const hasUserInteractedWithWelcomeRef = useRef(hasUserInteractedWithWelcome);
  const interactionHandlersReadyRef = useRef(false);

  // Keep refs in sync with state
  useEffect(() => {
    showSplashRef.current = showSplash;
  }, [showSplash]);

  useEffect(() => {
    hasUserInteractedWithWelcomeRef.current = hasUserInteractedWithWelcome;
  }, [hasUserInteractedWithWelcome]);

  // Fetch splash contrast configuration from Firestore
  useEffect(() => {
    const fetchSplashConfig = async () => {
      console.log('🎨 Fetching splash contrast configuration from Firestore...');
      const config = await SplashContrastService.getSplashContrastConfig();
      
      if (config) {
        console.log('✅ Splash contrast config loaded from Firestore:', config);
        setSplashConfig(config);
      } else {
        console.log('⚠️ Using default splash contrast config (Firestore fetch failed or no config found)');
      }
    };

    // Only fetch if user should see the splash screen
    if (showWelcomeScreen || showSplash) {
      fetchSplashConfig();
    }
  }, [showWelcomeScreen, showSplash]);

  // Function to dismiss the splash screen - memoized to prevent unnecessary re-renders
  const dismissSplash = useCallback(() => {
    if (!showSplashRef.current) return;
    
    // Clear any pending timeouts
    if (fadeTimeoutRef.current) {
      clearTimeout(fadeTimeoutRef.current);
      fadeTimeoutRef.current = null;
    }
    if (hideTimeoutRef.current) {
      clearTimeout(hideTimeoutRef.current);
      hideTimeoutRef.current = null;
    }
    if (stopIntervalRef.current) {
      clearInterval(stopIntervalRef.current);
      stopIntervalRef.current = null;
    }
    
    // Stop video if playing
    if (playerRef.current) {
      try {
        playerRef.current.pauseVideo();
      } catch (e) {
        // Ignore errors
      }
    }
    
    // Immediately hide
    setIsFading(true);
    setTimeout(() => {
      setShowSplash(false);
      // Mark as seen in localStorage
      localStorage.setItem(localStorageKey, 'true');
    }, 300); // Match the fade duration
  }, [localStorageKey]);

  // Load YouTube IFrame API and fetch video duration
  // ONLY if user will see the splash screen
  useEffect(() => {
    // Skip loading YouTube API if user has already seen the splash screen
    if (!showWelcomeScreen && !showSplash) {
      console.log('⏭️ SplashScreen: Skipping YouTube API load (user has seen splash)');
      return;
    }

    if (!videoId) return;

    const loadYouTubeAPI = async () => {
      // Load YouTube IFrame API if not already loaded
      if (!window.YT) {
        const tag = document.createElement('script');
        tag.src = 'https://www.youtube.com/iframe_api';
        const firstScriptTag = document.getElementsByTagName('script')[0];
        firstScriptTag.parentNode?.insertBefore(tag, firstScriptTag);

        // Wait for API to load
        await new Promise<void>((resolve) => {
          const originalCallback = window.onYouTubeIframeAPIReady;
          window.onYouTubeIframeAPIReady = () => {
            if (originalCallback) originalCallback();
            resolve();
          };
          // Timeout fallback
          setTimeout(() => resolve(), 3000);
        });
      }

      // Get video duration using IFrame API
      if (window.YT && window.YT.Player) {
        // Create a temporary hidden player to get duration
        const tempDiv = document.createElement('div');
        tempDiv.id = 'temp-youtube-player';
        tempDiv.style.display = 'none';
        document.body.appendChild(tempDiv);

        try {
          const tempPlayer = new window.YT.Player('temp-youtube-player', {
            videoId: videoId,
            events: {
              onReady: (event: any) => {
                try {
                  const duration = event.target.getDuration();
                  if (duration && duration > 0) {
                    setVideoDuration(duration);
                  } else {
                    setVideoDuration(180); // Fallback: assume 3 minutes
                  }
                  // Clean up temp player
                  event.target.destroy();
                  document.body.removeChild(tempDiv);
                } catch (e) {
                  console.warn('Error getting duration:', e);
                  setVideoDuration(180);
                  document.body.removeChild(tempDiv);
                }
              },
              onError: () => {
                setVideoDuration(180); // Fallback
                document.body.removeChild(tempDiv);
              },
            },
          });
        } catch (error) {
          console.warn('Error creating temp player:', error);
          setVideoDuration(180); // Fallback duration
          if (document.body.contains(tempDiv)) {
            document.body.removeChild(tempDiv);
          }
        }
      } else {
        // Fallback duration if API doesn't load
        setVideoDuration(180); // Assume 3 minutes
      }
    };

    loadYouTubeAPI();
  }, [videoId, showWelcomeScreen, showSplash]);

  // Calculate random start time when we have duration
  useEffect(() => {
    if (videoDuration && videoDuration > 0) {
      const durationSeconds = duration / 1000; // Convert to seconds (10 seconds)
      // Ensure we have enough video to play a full 10 seconds
      // maxStart ensures: randomStart + 10 <= videoDuration
      const maxStart = Math.max(0, Math.floor(videoDuration - durationSeconds));
      // If maxStart is 0 or negative, just start at 0 (video might be shorter than 10 seconds)
      const randomStart = maxStart > 0 ? Math.floor(Math.random() * (maxStart + 1)) : 0;
      setRandomStartTime(randomStart);
    }
  }, [videoDuration, duration]);

  // Handle continue button click - this gives us user interaction for unmuted autoplay
  const handleContinue = useCallback(() => {
    setHasUserInteracted(true);
    setShowWelcomeScreen(false);
    setShowSplash(true);
    
    // Start fade out slightly before the video ends
    fadeTimeoutRef.current = setTimeout(() => {
      setIsFading(true);
    }, duration - 300); // Start fade 300ms before end
    
    // Hide completely after duration
    hideTimeoutRef.current = setTimeout(() => {
      setShowSplash(false);
      // Mark as seen in localStorage
      localStorage.setItem(localStorageKey, 'true');
      // Clean up player
      if (playerRef.current) {
        try {
          playerRef.current.destroy();
        } catch (e) {
          // Ignore errors
        }
      }
    }, duration);
  }, [duration, localStorageKey]);

  // Handle user interaction on welcome screen - ONLY click or button press
  useEffect(() => {
    if (!showWelcomeScreen) return;
    // Don't listen if user already interacted or video sequence has started
    if (hasUserInteractedWithWelcome || videoStage !== 'none') return;

    const handleClick = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!hasUserInteractedWithWelcome && videoStage === 'none') {
        setHasUserInteractedWithWelcome(true);
        // Clear countdown interval
        if (countdownIntervalRef.current) {
          clearInterval(countdownIntervalRef.current);
          countdownIntervalRef.current = null;
        }
        
        // Hide welcome screen first to show login
        setShowWelcomeScreen(false);
        
        // After brief moment (Block 1 time), show modal with slide-up animation
        setTimeout(() => {
          setVideoStage('sideBySide');
          setVideoComparisonHalf('first');
          
          // Clean up pre-fetch iframes
          setTimeout(() => {
            const prefetch1 = document.getElementById('prefetch-video1');
            const prefetch2 = document.getElementById('prefetch-video2');
            if (prefetch1) document.body.removeChild(prefetch1);
            if (prefetch2) document.body.removeChild(prefetch2);
          }, 1000);
        }, splashConfig.blockOneTime || 800); // Block 1: Delay to show login page before modal appears
      }
    };

    const handleKeyPress = (e: KeyboardEvent) => {
      // Only trigger on actual button presses (not modifier keys)
      if (e.key.length === 1 || e.key === 'Enter' || e.key === 'Space') {
        e.preventDefault();
        e.stopPropagation();
        if (!hasUserInteractedWithWelcome && videoStage === 'none') {
          setHasUserInteractedWithWelcome(true);
          // Clear countdown interval
          if (countdownIntervalRef.current) {
            clearInterval(countdownIntervalRef.current);
            countdownIntervalRef.current = null;
          }
          
          // Hide welcome screen to show login
          setShowWelcomeScreen(false);
          
          // After brief moment (Block 1 time), show modal
          setTimeout(() => {
            setVideoStage('sideBySide');
            setVideoComparisonHalf('first');
            
            // Clean up pre-fetch iframes
            setTimeout(() => {
              const prefetch1 = document.getElementById('prefetch-video1');
              const prefetch2 = document.getElementById('prefetch-video2');
              if (prefetch1) document.body.removeChild(prefetch1);
              if (prefetch2) document.body.removeChild(prefetch2);
            }, 1000);
          }, splashConfig.blockOneTime || 800); // Block 1: Delay to show login page before modal appears
        }
      }
    };

    const handleTouch = (e: TouchEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!hasUserInteractedWithWelcome && videoStage === 'none') {
        setHasUserInteractedWithWelcome(true);
        // Clear countdown interval
        if (countdownIntervalRef.current) {
          clearInterval(countdownIntervalRef.current);
          countdownIntervalRef.current = null;
        }
        
        // Hide welcome screen to show login
        setShowWelcomeScreen(false);
        
        // After brief moment (Block 1 time), show modal
        setTimeout(() => {
          setVideoStage('sideBySide');
          setVideoComparisonHalf('first');
          
          // Clean up pre-fetch iframes
          setTimeout(() => {
            const prefetch1 = document.getElementById('prefetch-video1');
            const prefetch2 = document.getElementById('prefetch-video2');
            if (prefetch1) document.body.removeChild(prefetch1);
            if (prefetch2) document.body.removeChild(prefetch2);
          }, 1000);
        }, splashConfig.blockOneTime || 800); // Block 1: Delay to show login page before modal appears
      }
    };

    // Listen for click, touch, and button press (mobile support)
    window.addEventListener('click', handleClick, { capture: true, once: true });
    window.addEventListener('touchstart', handleTouch, { capture: true, once: true });
    window.addEventListener('keydown', handleKeyPress, { capture: true, once: true });
    
    // Mark handlers as ready after a brief delay to ensure they're attached
    const readyTimeout = setTimeout(() => {
      interactionHandlersReadyRef.current = true;
    }, 50);

    return () => {
      window.removeEventListener('click', handleClick, { capture: true });
      window.removeEventListener('touchstart', handleTouch, { capture: true });
      window.removeEventListener('keydown', handleKeyPress, { capture: true });
      clearTimeout(readyTimeout);
      interactionHandlersReadyRef.current = false;
    };
  }, [showWelcomeScreen, hasUserInteractedWithWelcome, videoStage]);

  // Auto-advance to login if no interaction after countdown completes
  // TEMPORARILY DISABLED FOR DEBUGGING - users must click/tap to proceed
  useEffect(() => {
    if (!showWelcomeScreen) {
      console.log('SplashScreen: Auto-advance skipped - welcome screen not showing');
      return;
    }
    if (hasUserInteractedWithWelcome) {
      console.log('SplashScreen: Auto-advance skipped - user already interacted');
      return; // Don't auto-advance if user interacted
    }

    console.log('SplashScreen: Auto-advance DISABLED for debugging - user must click/tap to proceed');

    // DISABLED: Auto-advance after countdown
    // Keeping this here to re-enable later once we confirm splash works on mobile
    /*
    const timeout = setTimeout(() => {
      if (!hasUserInteractedWithWelcomeRef.current) {
        console.log('SplashScreen: Auto-advancing to login after countdown (no interaction detected)');
        localStorage.setItem(localStorageKey, 'true');
        setShowWelcomeScreen(false);
      } else {
        console.log('SplashScreen: User interacted during countdown - not auto-advancing');
      }
    }, 11000);

    return () => {
      console.log('SplashScreen: Auto-advance effect cleanup');
      clearTimeout(timeout);
    };
    */
  }, [showWelcomeScreen, hasUserInteractedWithWelcome, localStorageKey]);

  // Countdown effect for welcome screen button (only if user hasn't interacted)
  useEffect(() => {
    if (!showWelcomeScreen || hasUserInteractedWithWelcome) {
      // Clear interval if welcome screen is hidden or user interacted
      if (countdownIntervalRef.current) {
        clearInterval(countdownIntervalRef.current);
        countdownIntervalRef.current = null;
      }
      return;
    }
    
    // Start countdown from 10
    console.log('Starting countdown from 10');
    setCountdown(10);
    
    // Clear any existing interval
    if (countdownIntervalRef.current) {
      clearInterval(countdownIntervalRef.current);
    }
    
    countdownIntervalRef.current = setInterval(() => {
      setCountdown((prev) => {
        console.log('Countdown tick:', prev);
        if (prev === null || prev === undefined || prev <= 1) {
          if (countdownIntervalRef.current) {
            clearInterval(countdownIntervalRef.current);
            countdownIntervalRef.current = null;
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      if (countdownIntervalRef.current) {
        clearInterval(countdownIntervalRef.current);
        countdownIntervalRef.current = null;
      }
    };
  }, [showWelcomeScreen, hasUserInteractedWithWelcome]);

  // Allow Escape key to close modal during video sequence
  useEffect(() => {
    if (videoStage === 'none') return;
    
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setModalFadingOut(true);
        setTimeout(() => {
          setVideoStage('none');
          setModalFadingOut(false);
          localStorage.setItem(localStorageKey, 'true');
        }, 700);
      }
    };

    document.addEventListener('keydown', handleEscape);
    
    return () => {
      document.removeEventListener('keydown', handleEscape);
    };
  }, [videoStage, localStorageKey]);

  // Control video playback when videoComparisonHalf changes
  useEffect(() => {
    if (videoStage !== 'sideBySide') return;
    
    // Fade volume gradually for smoother transitions
    const fadeVolume = (iframe: HTMLIFrameElement, targetVolume: number, duration: number = 500) => {
      const steps = 10;
      const stepDuration = duration / steps;
      let currentStep = 0;
      
      const fadeInterval = setInterval(() => {
        currentStep++;
        const volume = Math.round((currentStep / steps) * targetVolume);
        iframe.contentWindow?.postMessage(`{"event":"command","func":"setVolume","args":[${volume}]}`, '*');
        
        if (currentStep >= steps) {
          clearInterval(fadeInterval);
        }
      }, stepDuration);
    };
    
    // Control video playback via postMessage
    const controlVideos = (half: 'first' | 'second' | 'tagline') => {
      // Get both iframes by ID
      const video1Iframe = document.getElementById('video1-sidebyside') as HTMLIFrameElement;
      const video2Iframe = document.getElementById('video2-sidebyside') as HTMLIFrameElement;
      
      console.log(`🎬 Controlling videos for block: ${half}`, { video1Iframe, video2Iframe });
      
      if (half === 'first') {
        // Block 2A: Play video1, fade in sound, pause video2
        if (video1Iframe?.contentWindow) {
          console.log('▶️ Playing video 1 with sound fade-in');
          video1Iframe.contentWindow.postMessage('{"event":"command","func":"unMute","args":""}', '*');
          video1Iframe.contentWindow.postMessage('{"event":"command","func":"setVolume","args":[0]}', '*');
          video1Iframe.contentWindow.postMessage('{"event":"command","func":"playVideo","args":""}', '*');
          fadeVolume(video1Iframe, 100, 600);
        }
        if (video2Iframe?.contentWindow) {
          console.log('⏸️ Pausing video 2 with fade-out');
          video2Iframe.contentWindow.postMessage('{"event":"command","func":"setVolume","args":[0]}', '*');
          setTimeout(() => {
            video2Iframe.contentWindow?.postMessage('{"event":"command","func":"pauseVideo","args":""}', '*');
            video2Iframe.contentWindow?.postMessage('{"event":"command","func":"mute","args":""}', '*');
          }, 300);
        }
      } else if (half === 'second') {
        // Block 2B: Pause video1, play video2 with fade-in
        if (video1Iframe?.contentWindow) {
          console.log('⏸️ Pausing video 1 with fade-out');
          video1Iframe.contentWindow.postMessage('{"event":"command","func":"setVolume","args":[0]}', '*');
          setTimeout(() => {
            video1Iframe.contentWindow?.postMessage('{"event":"command","func":"pauseVideo","args":""}', '*');
            video1Iframe.contentWindow?.postMessage('{"event":"command","func":"mute","args":""}', '*');
          }, 300);
        }
        if (video2Iframe?.contentWindow) {
          console.log('▶️ Playing video 2 with sound fade-in');
          video2Iframe.contentWindow.postMessage('{"event":"command","func":"unMute","args":""}', '*');
          video2Iframe.contentWindow.postMessage('{"event":"command","func":"setVolume","args":[0]}', '*');
          video2Iframe.contentWindow.postMessage('{"event":"command","func":"playVideo","args":""}', '*');
          fadeVolume(video2Iframe, 100, 600);
        }
      } else if (half === 'tagline') {
        // Block 3: Pause both videos for tagline display with fade-out
        console.log('⏸️ Pausing both videos for tagline with fade-out');
        if (video1Iframe?.contentWindow) {
          video1Iframe.contentWindow.postMessage('{"event":"command","func":"setVolume","args":[0]}', '*');
          setTimeout(() => {
            video1Iframe.contentWindow?.postMessage('{"event":"command","func":"pauseVideo","args":""}', '*');
          }, 300);
        }
        if (video2Iframe?.contentWindow) {
          video2Iframe.contentWindow.postMessage('{"event":"command","func":"setVolume","args":[0]}', '*');
          setTimeout(() => {
            video2Iframe.contentWindow?.postMessage('{"event":"command","func":"pauseVideo","args":""}', '*');
          }, 300);
        }
      }
    };
    
    // Control videos immediately, then retry to ensure commands are received
    controlVideos(videoComparisonHalf);
    
    const retryTimeout1 = setTimeout(() => {
      controlVideos(videoComparisonHalf);
    }, 500);
    
    const retryTimeout2 = setTimeout(() => {
      controlVideos(videoComparisonHalf);
    }, 1000);
    
    const retryTimeout3 = setTimeout(() => {
      controlVideos(videoComparisonHalf);
    }, 1500);
    
    return () => {
      clearTimeout(retryTimeout1);
      clearTimeout(retryTimeout2);
      clearTimeout(retryTimeout3);
    };
  }, [videoStage, videoComparisonHalf]);

  // Handle video comparison stage transitions
  useEffect(() => {
    if (videoStage === 'sideBySide') {
      // Start with first half (video1 playing, video2 paused)
      setVideoComparisonHalf('first');
      
      const firstHalfDuration = splashConfig.durationLeft * 1000; // Convert to ms
      const secondHalfDuration = splashConfig.durationRight * 1000; // Convert to ms
      const taglineDuration = splashConfig.postVideoTaglineDuration || 3000; // Default 3s
      
      // After first duration, switch to second half (video2 playing, video1 paused)
      const switchToSecondHalf = setTimeout(() => {
        setVideoComparisonHalf('second');
      }, firstHalfDuration);
      
      // After second half plays, show post-video tagline (Block 3)
      const switchToTagline = setTimeout(() => {
        setVideoComparisonHalf('tagline');
      }, firstHalfDuration + secondHalfDuration);
      
      // After tagline displays, fade modal away (Block 4)
      const transitionToLogin = setTimeout(() => {
        // Start fade-out animation
        setModalFadingOut(true);
        
        // After animation completes, hide modal
        setTimeout(() => {
          setVideoStage('none');
          setModalFadingOut(false);
          localStorage.setItem(localStorageKey, 'true');
        }, 700); // Match animation duration
      }, firstHalfDuration + secondHalfDuration + taglineDuration);
      
      return () => {
        clearTimeout(switchToSecondHalf);
        clearTimeout(switchToTagline);
        clearTimeout(transitionToLogin);
      };
    }
  }, [videoStage, localStorageKey, splashConfig]);

  // Fade in welcome screen content initially and pre-fetch videos
  useEffect(() => {
    if (showWelcomeScreen && videoStage === 'none' && !hasUserInteractedWithWelcome) {
      setFadeState('in');
      setTimeout(() => setFadeState('visible'), 500);
      
      // Pre-fetch videos while user is reading "click anywhere to launch"
      console.log('Pre-fetching videos in background...');
      setTimeout(() => {
        // Extract video ID from URL
        const getVideoId = (url: string) => {
          const match = url.match(/embed\/([^?]+)/);
          return match ? match[1] : '';
        };
        
        const video1Id = getVideoId(splashConfig.urlLeft);
        const video2Id = getVideoId(splashConfig.urlRight);
        
        const video1Iframe = document.createElement('iframe');
        video1Iframe.src = `https://www.youtube.com/embed/${video1Id}?autoplay=0&mute=1&controls=0&start=${splashConfig.timeStartLeft}&rel=0&playsinline=1&enablejsapi=1`;
        video1Iframe.style.display = 'none';
        video1Iframe.style.position = 'absolute';
        video1Iframe.style.width = '1px';
        video1Iframe.style.height = '1px';
        video1Iframe.id = 'prefetch-video1';
        document.body.appendChild(video1Iframe);
        
        const video2Iframe = document.createElement('iframe');
        video2Iframe.src = `https://www.youtube.com/embed/${video2Id}?autoplay=0&mute=1&controls=0&start=${splashConfig.timeStartRight}&rel=0&playsinline=1&enablejsapi=1`;
        video2Iframe.style.display = 'none';
        video2Iframe.style.position = 'absolute';
        video2Iframe.style.width = '1px';
        video2Iframe.style.height = '1px';
        video2Iframe.id = 'prefetch-video2';
        document.body.appendChild(video2Iframe);
        
        console.log('Videos pre-fetched and ready');
      }, 1000); // Start pre-fetching after 1 second
    }
  }, [showWelcomeScreen, videoStage, hasUserInteractedWithWelcome, splashConfig]);


  useEffect(() => {
    // Initial state is already set in useState based on localStorage
    // This effect just handles cleanup on unmount
    // No need to check localStorage again here as it's already done in useState initializer

    // Cleanup on unmount
    return () => {
      if (fadeTimeoutRef.current) {
        clearTimeout(fadeTimeoutRef.current);
      }
      if (hideTimeoutRef.current) {
        clearTimeout(hideTimeoutRef.current);
      }
      if (playerRef.current) {
        try {
          playerRef.current.destroy();
        } catch (e) {
          // Ignore errors
        }
      }
      if (stopIntervalRef.current) {
        clearInterval(stopIntervalRef.current);
        stopIntervalRef.current = null;
      }
    };
  }, [localStorageKey]);

  // For maximum autoplay reliability, default to iframe embed (better autoplay support)
  // Only use IFrame API if we have duration AND API loads quickly
  useEffect(() => {
    if (!showSplash || !videoId) return;

    // If we have duration AND API is already loaded, we can use IFrame API for precise control
    if (videoDuration !== null && window.YT && window.YT.Player) {
      // Switch to IFrame API for better control (random start, precise stopping)
      setUseIframeFallback(false);
      return;
    }

    // Otherwise, stick with iframe for guaranteed autoplay
    // (We already default to useIframeFallback = true)
  }, [showSplash, videoId, videoDuration]);

  // Initialize YouTube IFrame API player when we have all requirements
  useEffect(() => {
    if (!showSplash || !videoId || useIframeFallback) return;
    if (!window.YT || !window.YT.Player || videoDuration === null || randomStartTime === 0) return;

    // Wait for the DOM element to exist
    const initPlayer = () => {
      const playerElement = document.getElementById('splash-video-player');
      if (!playerElement) {
        // Retry after a short delay if element doesn't exist yet
        setTimeout(initPlayer, 100);
        return;
      }

      // Make sure we're not creating a player on an element that already has one
      if (playerRef.current) {
        try {
          playerRef.current.destroy();
        } catch (e) {
          // Ignore errors
        }
      }

      try {
        const player = new window.YT.Player('splash-video-player', {
          videoId: videoId,
          playerVars: {
            autoplay: 1,
            start: randomStartTime,
            mute: 0, // Try unmuted first (browsers may block, but worth trying)
            controls: 0,
            loop: 0,
            rel: 0,
            modestbranding: 1,
            playsinline: 1,
          },
          events: {
            onReady: (event: any) => {
              // Ensure player is ready before making API calls
              if (!event || !event.target) return;
              // Try to play unmuted
              try {
                event.target.unMute();
                event.target.playVideo();
                setIsUnmuted(true);
                
                // Set up interval to stop video after exactly duration milliseconds
                const stopInterval = setInterval(() => {
                  try {
                    const currentTime = event.target.getCurrentTime();
                    const elapsed = currentTime - randomStartTime;
                    const durationSeconds = duration / 1000;
                    
                    // Stop video when we've played exactly 10 seconds
                    if (elapsed >= durationSeconds) {
                      event.target.pauseVideo();
                      clearInterval(stopInterval);
                      stopIntervalRef.current = null;
                    }
                  } catch (e) {
                    // If we can't get current time, stop after duration
                    clearInterval(stopInterval);
                    stopIntervalRef.current = null;
                  }
                }, 100); // Check every 100ms for precision
                
                stopIntervalRef.current = stopInterval;
                
                // Fallback: stop after duration even if interval fails
                setTimeout(() => {
                  try {
                    event.target.pauseVideo();
                    if (stopIntervalRef.current) {
                      clearInterval(stopIntervalRef.current);
                      stopIntervalRef.current = null;
                    }
                  } catch (e) {
                    // Ignore
                  }
                }, duration);
                
              } catch (e) {
                // If unmute fails, play muted (browsers block unmuted autoplay)
                // User interaction will unmute it
                try {
                  event.target.mute();
                  event.target.playVideo();
                  
                  // Set up interval to stop video after exactly duration milliseconds
                  const stopInterval = setInterval(() => {
                    try {
                      const currentTime = event.target.getCurrentTime();
                      const elapsed = currentTime - randomStartTime;
                      const durationSeconds = duration / 1000;
                      
                      // Stop video when we've played exactly 10 seconds
                      if (elapsed >= durationSeconds) {
                        event.target.pauseVideo();
                        clearInterval(stopInterval);
                        stopIntervalRef.current = null;
                      }
                    } catch (err) {
                      clearInterval(stopInterval);
                      stopIntervalRef.current = null;
                    }
                  }, 100);
                  
                  stopIntervalRef.current = stopInterval;
                  
                  // Fallback: stop after duration
                  setTimeout(() => {
                    try {
                      event.target.pauseVideo();
                      if (stopIntervalRef.current) {
                        clearInterval(stopIntervalRef.current);
                        stopIntervalRef.current = null;
                      }
                    } catch (err) {
                      // Ignore
                    }
                  }, duration);
                } catch (err) {
                  console.warn('Could not start video playback:', err);
                }
              }
            },
            onStateChange: (event: any) => {
              // If video starts playing, try to unmute
              if (event.data === window.YT.PlayerState.PLAYING && !isUnmuted) {
                try {
                  event.target.unMute();
                  setIsUnmuted(true);
                } catch (e) {
                  // Ignore - will unmute on user interaction
                }
              }
            },
            onError: (event: any) => {
              console.warn('YouTube player error:', event.data);
            },
          },
        });
        playerRef.current = player;
      } catch (error) {
        console.warn('Error initializing YouTube player, using iframe fallback:', error);
        // If IFrame API fails, fall back to direct iframe
        setUseIframeFallback(true);
      }
    };

    // Small delay to ensure DOM is ready
    const timeout = setTimeout(initPlayer, 300);
    return () => {
      clearTimeout(timeout);
      // Clean up player on unmount
      if (playerRef.current) {
        try {
          playerRef.current.destroy();
          playerRef.current = null;
        } catch (e) {
          // Ignore errors
        }
      }
    };
  }, [showSplash, videoId, randomStartTime, isUnmuted, videoDuration, useIframeFallback, duration]);

  // Set up dismissal handlers if dismissible
  useEffect(() => {
    if (!showSplash || !dismissible) return;

    // Listen for various user interactions
    const handleInteraction = () => {
      // Try to unmute on first interaction (browsers allow this)
      // First try IFrame API player if available
      if (playerRef.current && !isUnmuted) {
        try {
          playerRef.current.unMute();
          setIsUnmuted(true);
        } catch (e) {
          // Ignore errors
        }
      }
      
      // Also try to unmute via postMessage to iframe (for direct iframe embed)
      // This is the most reliable way to unmute when using direct iframe embed
      try {
        const iframe = document.querySelector('iframe[title="Splash screen video"]') as HTMLIFrameElement;
        if (iframe && iframe.contentWindow) {
          // Send unmute command via postMessage
          iframe.contentWindow.postMessage('{"event":"command","func":"unMute","args":""}', '*');
          // Also ensure video is playing
          iframe.contentWindow.postMessage('{"event":"command","func":"playVideo","args":""}', '*');
          setIsUnmuted(true);
          console.log('🔊 Unmuted video on user interaction via postMessage');
        }
      } catch (e) {
        console.warn('Could not unmute via postMessage:', e);
      }
      
      dismissSplash();
    };

    window.addEventListener('click', handleInteraction, { once: true, capture: true });
    window.addEventListener('keydown', handleInteraction, { once: true, capture: true });
    window.addEventListener('touchstart', handleInteraction, { once: true, capture: true });
    // Note: mousemove can be too sensitive, so we'll only use it after a short delay
    const mouseMoveTimeout = setTimeout(() => {
      window.addEventListener('mousemove', handleInteraction, { once: true, capture: true });
    }, 500); // Only start listening for mouse movement after 500ms

    return () => {
      window.removeEventListener('click', handleInteraction, { capture: true });
      window.removeEventListener('keydown', handleInteraction, { capture: true });
      window.removeEventListener('touchstart', handleInteraction, { capture: true });
      window.removeEventListener('mousemove', handleInteraction, { capture: true });
      clearTimeout(mouseMoveTimeout);
    };
  }, [showSplash, dismissible, dismissSplash, isUnmuted]);

  // Show welcome screen first - CHECK THIS BEFORE ANYTHING ELSE!
  const localStorageValue = typeof window !== 'undefined' ? localStorage.getItem(localStorageKey) : null;
  console.log('🔄 SplashScreen: Render called', { 
    showWelcomeScreen, 
    showSplash, 
    hasUserInteracted,
    hasUserInteractedWithWelcome,
    localStorageValue,
    localStorageKey,
    videoStage
  });
  console.log('🔄 SplashScreen: Will show welcome screen?', showWelcomeScreen);
  
  // Debug: Check if localStorage is unexpectedly set
  if (localStorageValue === 'true' && showWelcomeScreen) {
    console.warn('⚠️ SplashScreen: localStorage says seen but showWelcomeScreen is true - possible race condition');
  }
  
  // Always render for the modal effect
  return (
    <>
      {/* Welcome screen - only show when not playing videos */}
      {showWelcomeScreen && videoStage === 'none' && (
        <div
          className="fixed inset-0 flex flex-col items-center"
          style={{
            zIndex: 99999, // Even higher than video modal
            backgroundColor: 'hsl(0, 0%, 14%)', // Same dark gray as sidebar in dark mode (muted color)
            width: '100vw',
            height: '100vh',
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'auto', // Ensure it can receive clicks
          }}
        >
          {/* Centered content block */}
          <div 
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              transform: 'translateY(-16.67vh)', // Move up to center around upper 2/3 line (1/6 of viewport)
            }}
          >
            {/* Logo */}
            <div 
              className="w-full flex items-center justify-center" 
              style={{ 
                transform: 'scale(2)',
                transformOrigin: 'center'
              }}
            >
              <MultiColorIonoff 
                colors={['#FFE119', '#3CB44B', '#FABED4']} 
                animated={true}
              />
            </div>
            
            {/* Optional subtitle between logo and call to action */}
            {splashConfig.ionoffSubtitle && (
              <div
                className="text-base sm:text-lg px-4"
                style={{
                  color: '#f3f4f6',
                  marginTop: '2rem',
                  display: 'flex',
                  justifyContent: 'center',
                }}
                dangerouslySetInnerHTML={{ __html: splashConfig.ionoffSubtitle }}
              />
            )}
            
            {/* Call to action (configurable) */}
            <div className="text-center">
                <p
                  onClick={handleContinue}
                  className="text-sm sm:text-base cursor-pointer"
                  style={{
                    color: '#9ca3af',
                    textAlign: 'center',
                    marginTop: splashConfig.ionoffSubtitle ? '1.5rem' : '1.5rem',
                    touchAction: 'manipulation',
                  }}
                >
                  {splashConfig.ionoffCallToAction || 'click anywhere to launch'}
                </p>
            </div>
          </div>
        </div>
      )}

      {/* Side-by-side video comparison modal - separate from welcome screen */}
      {videoStage === 'sideBySide' && (
          <div
            className="fixed inset-0 z-[99998] flex items-center justify-center"
            style={{
              backgroundColor: 'rgba(0, 0, 0, 0.6)', // Slightly darker backdrop for better modal contrast
              backdropFilter: 'blur(4px)',
              zIndex: 99998,
              animation: modalFadingOut ? 'modalContractToCenter 0.7s ease-in forwards' : 'modalExpandFromCenter 0.7s ease-out forwards',
              transition: 'opacity 0.3s ease-in-out',
            }}
            onClick={(e) => {
              // Click outside modal to close
              if (e.target === e.currentTarget) {
                setModalFadingOut(true);
                setTimeout(() => {
                  setVideoStage('none');
                  setModalFadingOut(false);
                  localStorage.setItem(localStorageKey, 'true');
                }, 700);
              }
            }}
          >
            {/* Modal container for logo, heading and videos */}
            <div 
              className="flex flex-col items-center w-full px-4 max-w-7xl relative"
              style={{
                backgroundColor: 'hsl(0, 0%, 14%)', // Match page background
                borderRadius: '16px',
                padding: '2rem',
                paddingTop: '3rem',
                boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.9)',
                border: '1px solid rgba(255, 255, 255, 0.1)', // Subtle border for depth
              }}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Close button */}
              <button
                onClick={() => {
                  setModalFadingOut(true);
                  setTimeout(() => {
                    setVideoStage('none');
                    setModalFadingOut(false);
                    localStorage.setItem(localStorageKey, 'true');
                  }, 700);
                }}
                className="absolute top-4 right-4 text-white hover:text-gray-300 transition-colors z-10"
                style={{
                  fontSize: '1.5rem',
                  lineHeight: '1',
                  padding: '0.5rem',
                  cursor: 'pointer',
                  background: 'none',
                  border: 'none',
                }}
                aria-label="Close modal"
              >
                ✕
              </button>

              {/* ionoff logo at top - no animation, appears with tagline */}
              <div 
                className="mb-6 flex items-center justify-center"
                style={{
                  transition: 'opacity 0.8s ease-in-out, transform 0.8s ease-in-out',
                  opacity: videoComparisonHalf === 'tagline' ? 1 : 0,
                  transform: videoComparisonHalf === 'tagline' ? 'scale(1)' : 'scale(0.95)',
                }}
              >
                <MultiColorIonoff 
                  colors={['#FFE119', '#3CB44B', '#FABED4']} 
                  animated={false}
                />
              </div>

              {/* Post-video tagline (Block 3) - CENTERED ACROSS BOTH VIDEOS */}
              <div className="pb-4 relative w-full" style={{ minHeight: '5rem', marginBottom: '1rem' }}>
                <h2 
                  className="text-xl sm:text-2xl md:text-3xl font-semibold text-white"
                  style={{
                    textAlign: 'center',
                    transition: 'opacity 0.8s ease-in-out, transform 0.8s ease-in-out',
                    opacity: videoComparisonHalf === 'tagline' ? 1 : 0,
                    transform: videoComparisonHalf === 'tagline' ? 'translateY(0)' : 'translateY(10px)',
                    pointerEvents: videoComparisonHalf === 'tagline' ? 'auto' : 'none',
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    right: 0,
                    fontFamily: "'Special Elite', serif",
                  }}
                >
                  {splashConfig.postVideoTagline}
                </h2>
              </div>

              {/* Side-by-side videos container with headings */}
              <div className="flex gap-4" style={{ width: '100%', maxWidth: '1400px' }}>
              {/* Video 1 (left side) with heading */}
              <div className="flex flex-col" style={{ width: '45%', maxWidth: '600px' }}>
                {/* First heading (Block 2 - left video) - CENTERED OVER LEFT VIDEO */}
                <h2 
                  className="text-xl sm:text-2xl md:text-3xl font-semibold text-white mb-4"
                  style={{
                    textAlign: 'center',
                    transition: 'opacity 0.8s ease-in-out, transform 0.8s ease-in-out',
                    opacity: videoComparisonHalf === 'first' ? 1 : 0,
                    transform: videoComparisonHalf === 'first' ? 'translateY(0)' : 'translateY(10px)',
                    pointerEvents: videoComparisonHalf === 'first' ? 'auto' : 'none',
                    minHeight: videoComparisonHalf === 'first' ? 'auto' : '0',
                    position: videoComparisonHalf === 'first' ? 'relative' : 'absolute',
                    width: '100%',
                  }}
                >
                  {splashConfig.headingLeft}
                </h2>
                
                <div 
                  className="relative"
                  style={{
                    width: '100%',
                    aspectRatio: '16/9',
                    opacity: videoComparisonHalf === 'first' ? 1 : (splashConfig.contrastRatio || 0.15),
                    transition: 'opacity 0.8s ease-in-out, transform 0.8s ease-in-out',
                    transform: videoComparisonHalf === 'first' ? 'scale(1)' : 'scale(0.98)',
                    pointerEvents: 'none', // Disable all interactions
                  }}
                >
                <iframe
                  key="video1-sidebyside"
                  id="video1-sidebyside"
                  src={`${splashConfig.urlLeft}?autoplay=0&mute=1&controls=0&start=${splashConfig.timeStartLeft}&rel=0&playsinline=1&enablejsapi=1`}
                  className="absolute inset-0 w-full h-full"
                  width="100%"
                  height="100%"
                  style={{
                    width: '100%',
                    height: '100%',
                    border: 'none',
                    pointerEvents: 'none', // Disable all interactions
                  }}
                  allow="autoplay; encrypted-media"
                  allowFullScreen={false}
                  title="Left video"
                  frameBorder="0"
                />
                </div>
              </div>

              {/* Video 2 (right side) with heading */}
              <div className="flex flex-col" style={{ width: '45%', maxWidth: '600px' }}>
                {/* Second heading (Block 2 - right video) - CENTERED OVER RIGHT VIDEO */}
                <h2 
                  className="text-xl sm:text-2xl md:text-3xl font-semibold text-white mb-4"
                  style={{
                    textAlign: 'center',
                    transition: 'opacity 0.8s ease-in-out, transform 0.8s ease-in-out',
                    opacity: videoComparisonHalf === 'second' ? 1 : 0,
                    transform: videoComparisonHalf === 'second' ? 'translateY(0)' : 'translateY(10px)',
                    pointerEvents: videoComparisonHalf === 'second' ? 'auto' : 'none',
                    minHeight: videoComparisonHalf === 'second' ? 'auto' : '0',
                    position: videoComparisonHalf === 'second' ? 'relative' : 'absolute',
                    width: '100%',
                  }}
                >
                  {splashConfig.headingRight}
                </h2>
                
                <div 
                  className="relative"
                  style={{
                    width: '100%',
                    aspectRatio: '16/9',
                    opacity: videoComparisonHalf === 'second' ? 1 : (splashConfig.contrastRatio || 0.15),
                    transition: 'opacity 0.8s ease-in-out, transform 0.8s ease-in-out',
                    transform: videoComparisonHalf === 'second' ? 'scale(1)' : 'scale(0.98)',
                    pointerEvents: 'none', // Disable all interactions
                  }}
                >
                <iframe
                  key="video2-sidebyside"
                  id="video2-sidebyside"
                  src={`${splashConfig.urlRight}?autoplay=0&mute=1&controls=0&start=${splashConfig.timeStartRight}&rel=0&playsinline=1&enablejsapi=1`}
                  className="absolute inset-0 w-full h-full"
                  width="100%"
                  height="100%"
                  style={{
                    width: '100%',
                    height: '100%',
                    border: 'none',
                    pointerEvents: 'none', // Disable all interactions
                  }}
                  allow="autoplay; encrypted-media"
                  allowFullScreen={false}
                  title="Right video"
                  frameBorder="0"
                />
                </div>
              </div>
              </div>
            </div>
          </div>
        )}
    </>
  );
};

export default SplashScreen;

