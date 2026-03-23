import React, { useState, useEffect } from 'react';
import { MultiColorIonoff } from '../../components/ui/MultiColorIonoff';
import { Eye, EyeOff } from 'lucide-react';
import { SplashContrastService } from '../services/splashContrastService';

interface PasswordGateProps {
  children: React.ReactNode;
}

const PasswordGate: React.FC<PasswordGateProps> = ({ children }) => {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [postVideoTagline, setPostVideoTagline] = useState('one you, many AIs, harmonized'); // Default fallback

  // Fetch postVideoTagline from Firestore
  useEffect(() => {
    const fetchTagline = async () => {
      const config = await SplashContrastService.getSplashContrastConfig();
      if (config?.postVideoTagline) {
        setPostVideoTagline(config.postVideoTagline);
      }
    };
    fetchTagline();
  }, []);

  // Check if already authenticated in this session
  useEffect(() => {
    const authenticated = sessionStorage.getItem('dev_authenticated');
    if (authenticated === 'true') {
      setIsAuthenticated(true);
    }
  }, []);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    
    // Simple password check
    if (password === 'your-preview-password') {
      setIsAuthenticated(true);
      sessionStorage.setItem('dev_authenticated', 'true');
      setError('');
    } else {
      setError('Incorrect password. Please try again.');
      setPassword('');
    }
  };

  if (isAuthenticated) {
    return <>{children}</>;
  }

  return (
    <div 
      className="min-h-screen flex items-center justify-center p-4"
      style={{
        backgroundColor: 'hsl(0, 0%, 14%)', // Same dark gray as splash/welcome screens
      }}
    >
      <div className="rounded-lg shadow-2xl p-8 max-w-md w-full border border-gray-700" style={{ backgroundColor: 'hsl(0, 0%, 18%)' }}>
        <div className="text-center mb-8">
          {/* Logo - same as splash screen, bigger */}
          <div className="mb-4 w-full flex items-center justify-center" style={{ transform: 'scale(1.5)' }}>
            <MultiColorIonoff colors={['#FFE119', '#3CB44B', '#FABED4']} />
          </div>
          <p className="text-gray-300 text-base font-medium mb-2" style={{ color: '#d1d5db', fontFamily: "'Special Elite', serif" }}>
            {postVideoTagline}
          </p>
          <p className="text-gray-400 text-sm">Developer Preview</p>
        </div>
        
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="password" className="block text-sm font-medium text-gray-300 mb-2">
              Enter Access Password
            </label>
            <div className="relative">
              <input
                type={showPassword ? 'text' : 'password'}
                id="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-4 py-3 pr-12 bg-gray-700 border border-gray-600 rounded-lg text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-500 focus:border-transparent"
                placeholder="Password"
                autoFocus
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3 top-1/2 transform -translate-y-1/2 text-gray-400 hover:text-gray-300 focus:outline-none"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
              >
                {showPassword ? (
                  <EyeOff size={20} />
                ) : (
                  <Eye size={20} />
                )}
              </button>
            </div>
          </div>
          
          {error && (
            <div className="text-red-400 text-sm bg-red-900/20 border border-red-800 rounded-lg p-3">
              {error}
            </div>
          )}
          
          <button
            type="submit"
            className="w-full font-medium py-3 px-4 rounded-lg transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-gray-500 focus:ring-offset-2 focus:ring-offset-gray-800"
            style={{
              backgroundColor: '#ffffff',
              color: '#000000',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = '#e5e7eb';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = '#ffffff';
            }}
          >
            Access Application
          </button>
        </form>
        
        <div className="mt-6 text-center">
          <p className="text-gray-500 text-xs">
            This is a private developer preview. If you don't have the password, please contact the administrator.
          </p>
        </div>
      </div>
    </div>
  );
};

export default PasswordGate;

