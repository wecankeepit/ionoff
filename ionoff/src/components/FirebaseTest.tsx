import React, { useEffect, useState } from 'react';
import { auth, db } from '../firebase/config';
import { collection, getDocs } from 'firebase/firestore';
import { onAuthStateChanged } from 'firebase/auth';

const FirebaseTest: React.FC = () => {
  const [status, setStatus] = useState<string>('Testing Firebase connection...');
  const [authStatus, setAuthStatus] = useState<string>('Checking authentication...');

  useEffect(() => {
    const testConnection = async () => {
      try {
        // Test Firestore connection
        const testCollection = collection(db, 'test');
        await getDocs(testCollection);
        setStatus('✅ Firebase Firestore connected successfully!');
      } catch (error) {
        setStatus(`❌ Firebase Firestore connection failed: ${error}`);
      }
    };

    // Test Authentication
    const unsubscribe = onAuthStateChanged(auth, (user: any) => {
      if (user) {
        setAuthStatus(`✅ User authenticated: ${user.uid}`);
      } else {
        setAuthStatus('ℹ️ No user authenticated (this is normal for anonymous auth)');
      }
    });

    testConnection();

    // Cleanup subscription
    return () => unsubscribe();
  }, []);

  return (
    <div className="p-6 border rounded-lg bg-card">
      <h3 className="text-lg font-semibold mb-4">Firebase Connection Test</h3>
      <div className="space-y-2">
        <p><strong>Firestore:</strong> {status}</p>
        <p><strong>Authentication:</strong> {authStatus}</p>
      </div>
    </div>
  );
};

export default FirebaseTest;
