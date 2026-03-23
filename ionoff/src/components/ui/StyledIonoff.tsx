import React from 'react';
import { cn } from '../../lib/utils';

interface StyledIonoffProps {
  className?: string;
}

export const StyledIonoff: React.FC<StyledIonoffProps> = ({ 
  className
}) => {
  return (
    <span className={cn("inline-block", className)}>
      <span className="text-gray-500 dark:text-gray-400">i</span>
      <span className="text-black dark:text-white">on</span>
      <span className="text-gray-500 dark:text-gray-400">off</span>
    </span>
  );
};

export const StyledIonoffBlocks: React.FC<StyledIonoffProps> = ({ className }) => {
  return (
    <span className={cn("inline-flex items-center gap-[3px]", className)}>
      <span className="inline-flex items-center justify-center px-1.5 py-0.5 rounded-sm bg-black text-[0.55rem] uppercase font-semibold leading-none tracking-[0.08em] text-[#ffe119]">i</span>
      <span className="inline-flex items-center justify-center px-1.5 py-0.5 rounded-sm bg-black text-[0.55rem] uppercase font-semibold leading-none tracking-[0.08em] text-[#3cb44b]">on</span>
      <span className="inline-flex items-center justify-center px-1.5 py-0.5 rounded-sm bg-black text-[0.55rem] uppercase font-semibold leading-none tracking-[0.08em] text-[#fabed4]">off</span>
    </span>
  );
};
