import React from 'react';
import { CursorPosition } from '../../hooks/useTypewriter';
import './TypewriterHammer.css';

interface TypewriterHammerProps {
  cursorPos: CursorPosition;
  containerWidth: number;
  containerHeight: number;
}

export const TypewriterHammer: React.FC<TypewriterHammerProps> = ({ 
  cursorPos, 
  containerWidth, 
  containerHeight 
}) => {
  // Fixed centerpoint of the page/container (origin)
  const centerX = containerWidth / 2;
  const centerY = containerHeight / 2;
  
  // Find the point on the character bounding box closest to the origin
  const findClosestPointOnBox = (
    box: { left: number; top: number; right: number; bottom: number },
    originX: number,
    originY: number
  ): { x: number; y: number } => {
    // Clamp the origin point to the bounding box
    // The closest point is the point on the box that's closest to the origin
    const closestX = Math.max(box.left, Math.min(box.right, originX));
    const closestY = Math.max(box.top, Math.min(box.bottom, originY));
    
    return { x: closestX, y: closestY };
  };

  // Get the character bounding box or use cursor position as fallback
  const charBox = cursorPos.charBoundingBox;
  let terminusX: number;
  let terminusY: number;

  if (charBox) {
    // Find the point on the character bounding box closest to the origin
    const closestPoint = findClosestPointOnBox(charBox, centerX, centerY);
    terminusX = closestPoint.x;
    terminusY = closestPoint.y;
  } else {
    // Fallback to cursor position if bounding box not available
    terminusX = cursorPos.x;
    terminusY = cursorPos.y;
  }

  // Calculate line properties
  const dx = terminusX - centerX;
  const dy = terminusY - centerY;
  const length = Math.sqrt(dx * dx + dy * dy);
  const angle = Math.atan2(dy, dx) * (180 / Math.PI);

  return (
    <div 
      className="typewriter-hammer-line"
      style={{
        left: `${centerX}px`,
        top: `${centerY}px`,
        width: `${length}px`,
        transform: `rotate(${angle}deg)`,
        transformOrigin: '0 0',
      }}
    />
  );
};

