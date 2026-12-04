// ============================================================
// Auth Routes
// ============================================================
// Ye file URLs ko Controllers se jodhti hai

const express = require('express');
const router = express.Router();

const {
  login,
  register,
  getMe,
  changePassword,
  getMyPermissions,
  sendForgotPasswordOtp,
  verifyForgotPasswordOtp,
  resetForgottenPassword
} = require('../controllers/authController');
const { protect } = require('../middlewares/authMiddleware');
const tenantGuard = require('../middlewares/tenantGuard');

// Public Routes (login ke bina access)
router.post('/login', login);         // POST /api/auth/login
router.post('/register', register);   // POST /api/auth/register
router.post('/forgot-password/send-otp', sendForgotPasswordOtp);       // POST /api/auth/forgot-password/send-otp
router.post('/forgot-password/verify-otp', verifyForgotPasswordOtp);   // POST /api/auth/forgot-password/verify-otp
router.post('/reset-forgotten-password', resetForgottenPassword); // POST /api/auth/reset-forgotten-password

// Protected Routes (JWT token required)
router.get('/me', protect, tenantGuard, getMe);    // GET /api/auth/me
router.post('/change-password', protect, changePassword); // POST /api/auth/change-password

// Permission check - any authenticated user can get their own role's permissions
router.get('/my-permissions', protect, tenantGuard, getMyPermissions); // GET /api/auth/my-permissions

module.exports = router;
