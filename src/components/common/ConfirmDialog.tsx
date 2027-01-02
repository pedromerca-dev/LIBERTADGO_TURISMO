import React from 'react';
import { ConfirmationModal } from '../admin/ConfirmationModal.tsx';

interface ConfirmDialogProps {
  isOpen: boolean;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  isProcessing?: boolean;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
  variant?: 'danger' | 'warning' | 'primary';
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  isOpen,
  title,
  message,
  confirmText = 'Confirmar',
  cancelText = 'Cancelar',
  isProcessing = false,
  onConfirm,
  onClose,
  variant = 'primary',
}) => {
  return (
    <ConfirmationModal
      isOpen={isOpen}
      title={title}
      description={message}
      confirmText={confirmText}
      cancelText={cancelText}
      isLoading={isProcessing}
      variant={variant === 'primary' ? 'normal' : variant}
      operationType={variant === 'danger' ? 'delete' : variant === 'warning' ? 'warning' : 'custom'}
      onConfirm={onConfirm}
      onCancel={onClose}
    />
  );
};
