// SeeWhy LIVE - Production Backend
// Enterprise-grade API with streaming, payments, real-time chat, and multi-platform RTMP
// Industry-standard Node.js application with comprehensive error handling and monitoring

require('dotenv').config();
const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const mongoose = require('mongoose');
const Redis = require('ioredis');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const AWS = require('aws-sdk');
const multer = require('multer');
const crypto = require('crypto');
const compression = require('compression');
const morgan = require('morgan');
const { createClient } = require('redis');
const promClient = require('prom-client');

// ==================== CONFIGURATION ====================

const config = {
  port: process.env.PORT || 5000,
  nodeEnv: process.env.NODE_ENV || 'development',
  mongodbUri: process.env.MONGODB_URI || 'mongodb://localhost:27017/seewhy',
  jwtSecret: process.env.JWT_SECRET,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '30d',
  redisHost: process.env.REDIS_HOST || 'localhost',
  redisPort: parseInt(process.env.REDIS_PORT) || 6379,
  platformFee: parseFloat(process.env.PLATFORM_FEE) || 0.10,
  minTipAmount: parseInt(process.env.MIN_TIP_AMOUNT) || 100,
  minWithdrawal: parseInt(process.env.MIN_WITHDRAWAL) || 1000,
  maxFileSize: parseInt(process.env.MAX_FILE_SIZE) || 500 * 1024 * 1024,
  corsOrigins: process.env.CORS_ORIGINS?.split(',') || ['*'],
  awsRegion: process.env.AWS_REGION || 'us-east-1',
  s3Bucket: process.env.S3_BUCKET || 'seewhy-media',
};

// Validate required configuration
const requiredEnvVars = ['JWT_SECRET'];
for (const envVar of requiredEnvVars) {
  if (!process.env[envVar]) {
    console.error(`Missing required environment variable: ${envVar}`);
    process.exit(1);
  }
}

// ==================== INITIALIZE EXPRESS & SOCKET.IO ====================

const app = express();
const server = http.createServer(app);
const io = socketIO(server, {
  cors: {
    origin: config.corsOrigins,
    credentials: true,
    methods: ['GET', 'POST']
  },
  pingTimeout: 60000,
  pingInterval: 25000,
  transports: ['websocket', 'polling']
});

// ==================== PROMETHEUS METRICS ====================

const collectDefaultMetrics = promClient.collectDefaultMetrics;
collectDefaultMetrics({ prefix: 'seewhy_' });

const httpRequestDuration = new promClient.Histogram({
  name: 'seewhy_http_request_duration_seconds',
  help: 'Duration of HTTP requests in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.001, 0.005, 0.015, 0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 1]
});

const activeConnections = new promClient.Gauge({
  name: 'seewhy_websocket_connections_active',
  help: 'Number of active WebSocket connections'
});

const streamViewers = new promClient.Gauge({
  name: 'seewhy_stream_viewers_total',
  help: 'Total viewers across all streams'
});

// ==================== REDIS CONNECTION ====================

let redis;
let redisSubscriber;

const initRedis = async () => {
  try {
    redis = new Redis({
      host: config.redisHost,
      port: config.redisPort,
      password: process.env.REDIS_PASSWORD,
      retryStrategy: (times) => {
        const delay = Math.min(times * 50, 2000);
        return delay;
      },
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: true
    });

    redis.on('connect', () => console.log('Redis: Connecting...'));
    redis.on('ready', () => console.log('Redis: Connected and ready'));
    redis.on('error', (err) => console.error('Redis error:', err.message));
    redis.on('close', () => console.log('Redis: Connection closed'));

    await redis.connect();

    // Subscriber for pub/sub
    redisSubscriber = redis.duplicate();
    await redisSubscriber.connect();

    return true;
  } catch (error) {
    console.error('Redis connection failed:', error.message);
    return false;
  }
};

// ==================== AWS SERVICES ====================

AWS.config.update({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  region: config.awsRegion
});

const s3 = new AWS.S3();
const ivs = new AWS.IVS();

// ==================== MIDDLEWARE ====================

// Security headers
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));

// Compression
app.use(compression());

// CORS
app.use(cors({
  origin: config.corsOrigins.includes('*') ? true : config.corsOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));

// Body parsing
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Request logging
if (config.nodeEnv !== 'test') {
  app.use(morgan(':method :url :status :response-time ms - :res[content-length]'));
}

// Request timing middleware
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = (Date.now() - start) / 1000;
    httpRequestDuration.labels(req.method, req.route?.path || req.path, res.statusCode).observe(duration);
  });
  next();
});

// Rate limiting configurations
const createRateLimiter = (windowMs, max, message) => rateLimit({
  windowMs,
  max,
  message: { error: message },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => config.nodeEnv === 'test'
});

const apiLimiter = createRateLimiter(15 * 60 * 1000, 100, 'Too many requests, please try again later');
const authLimiter = createRateLimiter(60 * 60 * 1000, 10, 'Too many auth attempts, please try again later');
const paymentLimiter = createRateLimiter(60 * 1000, 5, 'Too many payment requests, please try again later');

app.use('/api/', apiLimiter);
app.use('/api/auth/', authLimiter);
app.use('/api/payments/', paymentLimiter);

// File upload configuration
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxFileSize },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'video/mp4', 'video/webm'];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type'), false);
    }
  }
});

// ==================== MONGOOSE SCHEMAS ====================

const userSchema = new mongoose.Schema({
  username: {
    type: String,
    unique: true,
    required: [true, 'Username is required'],
    trim: true,
    minlength: [3, 'Username must be at least 3 characters'],
    maxlength: [30, 'Username cannot exceed 30 characters'],
    match: [/^[a-zA-Z0-9_]+$/, 'Username can only contain letters, numbers, and underscores']
  },
  email: {
    type: String,
    unique: true,
    required: [true, 'Email is required'],
    lowercase: true,
    trim: true,
    match: [/^\S+@\S+\.\S+$/, 'Please provide a valid email']
  },
  password: {
    type: String,
    required: [true, 'Password is required'],
    minlength: [8, 'Password must be at least 8 characters'],
    select: false
  },
  displayName: {
    type: String,
    trim: true,
    maxlength: [50, 'Display name cannot exceed 50 characters']
  },
  avatar: String,
  bio: {
    type: String,
    maxlength: [500, 'Bio cannot exceed 500 characters']
  },
  streamKey: {
    type: String,
    unique: true,
    sparse: true
  },
  balance: {
    type: Number,
    default: 0,
    min: [0, 'Balance cannot be negative']
  },
  totalEarnings: {
    type: Number,
    default: 0,
    min: [0, 'Total earnings cannot be negative']
  },
  pendingBalance: {
    type: Number,
    default: 0
  },
  followers: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }],
  following: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }],
  verified: {
    type: Boolean,
    default: false
  },
  role: {
    type: String,
    enum: ['user', 'moderator', 'admin'],
    default: 'user'
  },
  ivsChannel: {
    arn: String,
    playbackUrl: String,
    ingestEndpoint: String,
    streamKey: String
  },
  rtmpDestinations: [{
    platform: {
      type: String,
      enum: ['twitch', 'youtube', 'facebook', 'tiktok', 'custom']
    },
    name: String,
    url: String,
    key: { type: String, select: false },
    enabled: { type: Boolean, default: true }
  }],
  paymentMethods: {
    cashApp: String,
    venmo: String,
    zelle: String,
    paypal: String,
    stripe: {
      accountId: String,
      onboardingComplete: Boolean,
      payoutsEnabled: Boolean
    }
  },
  subscriptionTier: {
    type: String,
    enum: ['free', 'pro', 'premium', 'enterprise'],
    default: 'free'
  },
  preferences: {
    notifications: {
      email: { type: Boolean, default: true },
      push: { type: Boolean, default: true },
      sms: { type: Boolean, default: false }
    },
    privacy: {
      showOnline: { type: Boolean, default: true },
      allowDMs: { type: Boolean, default: true }
    }
  },
  stats: {
    totalStreams: { type: Number, default: 0 },
    totalViewers: { type: Number, default: 0 },
    totalWatchTime: { type: Number, default: 0 }
  },
  banned: {
    type: Boolean,
    default: false
  },
  banReason: String,
  banExpires: Date,
  lastLogin: Date,
  lastStreamAt: Date,
  createdAt: {
    type: Date,
    default: Date.now
  },
  updatedAt: Date
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});

// Indexes
userSchema.index({ username: 'text', displayName: 'text' });
userSchema.index({ createdAt: -1 });
userSchema.index({ 'stats.totalViewers': -1 });

// Virtual for follower count
userSchema.virtual('followerCount').get(function() {
  return this.followers?.length || 0;
});

userSchema.virtual('followingCount').get(function() {
  return this.following?.length || 0;
});

// Pre-save middleware
userSchema.pre('save', async function(next) {
  if (!this.isModified('password')) return next();
  this.password = await bcrypt.hash(this.password, 12);
  next();
});

// Instance method to check password
userSchema.methods.comparePassword = async function(candidatePassword) {
  return bcrypt.compare(candidatePassword, this.password);
};

const streamSchema = new mongoose.Schema({
  title: {
    type: String,
    required: [true, 'Stream title is required'],
    trim: true,
    maxlength: [100, 'Title cannot exceed 100 characters']
  },
  description: {
    type: String,
    maxlength: [2000, 'Description cannot exceed 2000 characters']
  },
  host: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: [true, 'Stream must have a host']
  },
  type: {
    type: String,
    enum: ['single', 'panel', 'audio', 'cohosts', 'interview'],
    default: 'single'
  },
  category: {
    type: String,
    enum: ['gaming', 'music', 'talk', 'sports', 'education', 'creative', 'irl', 'tech', 'other'],
    default: 'other'
  },
  tags: [{
    type: String,
    trim: true,
    maxlength: 25
  }],
  live: {
    type: Boolean,
    default: false,
    index: true
  },
  viewers: {
    type: Number,
    default: 0,
    min: 0
  },
  peakViewers: {
    type: Number,
    default: 0
  },
  totalViews: {
    type: Number,
    default: 0
  },
  streamKey: {
    type: String,
    select: false
  },
  playbackUrl: String,
  thumbnail: String,
  thumbnailGenerated: Date,
  guests: [{
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    role: {
      type: String,
      enum: ['cohost', 'guest', 'moderator', 'vip']
    },
    joinedAt: Date,
    leftAt: Date,
    kicked: Boolean
  }],
  moderators: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }],
  bannedUsers: [{
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reason: String,
    bannedAt: { type: Date, default: Date.now }
  }],
  settings: {
    chatEnabled: { type: Boolean, default: true },
    slowMode: { type: Number, default: 0 },
    subscriberOnly: { type: Boolean, default: false },
    ageRestricted: { type: Boolean, default: false },
    replayEnabled: { type: Boolean, default: true }
  },
  donations: [{
    from: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    amount: Number,
    message: { type: String, maxlength: 200 },
    timestamp: { type: Date, default: Date.now },
    displayed: { type: Boolean, default: false }
  }],
  chatMessageCount: {
    type: Number,
    default: 0
  },
  startedAt: Date,
  endedAt: Date,
  scheduledFor: Date,
  duration: Number,
  recordingUrl: String,
  recordingSize: Number,
  replayViews: {
    type: Number,
    default: 0
  },
  featured: {
    type: Boolean,
    default: false
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true,
  toJSON: { virtuals: true }
});

// Indexes
streamSchema.index({ live: 1, viewers: -1 });
streamSchema.index({ host: 1, createdAt: -1 });
streamSchema.index({ category: 1, live: 1 });
streamSchema.index({ tags: 1 });
streamSchema.index({ featured: 1, live: 1 });
streamSchema.index({ scheduledFor: 1 });

const transactionSchema = new mongoose.Schema({
  type: {
    type: String,
    enum: ['tip', 'subscription', 'withdrawal', 'refund', 'deposit', 'payout'],
    required: true
  },
  from: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  to: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  stream: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Stream'
  },
  amount: {
    type: Number,
    required: [true, 'Transaction amount is required'],
    min: [0, 'Amount must be positive']
  },
  platformFee: {
    type: Number,
    default: 0
  },
  netAmount: Number,
  currency: {
    type: String,
    default: 'USD',
    uppercase: true
  },
  status: {
    type: String,
    enum: ['pending', 'processing', 'completed', 'failed', 'refunded', 'cancelled'],
    default: 'pending'
  },
  paymentMethod: {
    type: String,
    enum: ['stripe', 'cashapp', 'venmo', 'zelle', 'paypal', 'bank', 'crypto']
  },
  stripePaymentIntentId: String,
  stripeTransferId: String,
  externalTransactionId: String,
  metadata: mongoose.Schema.Types.Mixed,
  failureReason: String,
  processedAt: Date,
  createdAt: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true
});

// Indexes
transactionSchema.index({ from: 1, createdAt: -1 });
transactionSchema.index({ to: 1, createdAt: -1 });
transactionSchema.index({ status: 1 });
transactionSchema.index({ stripePaymentIntentId: 1 });

const notificationSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  type: {
    type: String,
    enum: ['follow', 'tip', 'stream_start', 'mention', 'system', 'achievement', 'subscription'],
    required: true
  },
  title: {
    type: String,
    required: true,
    maxlength: 100
  },
  message: {
    type: String,
    maxlength: 500
  },
  link: String,
  image: String,
  read: {
    type: Boolean,
    default: false
  },
  actionTaken: Boolean,
  relatedUser: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  relatedStream: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Stream'
  },
  createdAt: {
    type: Date,
    default: Date.now,
    expires: 30 * 24 * 60 * 60 // Auto-delete after 30 days
  }
});

// Indexes
notificationSchema.index({ user: 1, read: 1, createdAt: -1 });

const chatMessageSchema = new mongoose.Schema({
  stream: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Stream',
    required: true,
    index: true
  },
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  username: String,
  avatar: String,
  verified: Boolean,
  role: {
    type: String,
    enum: ['viewer', 'subscriber', 'moderator', 'vip', 'host']
  },
  message: {
    type: String,
    required: true,
    maxlength: 500
  },
  type: {
    type: String,
    enum: ['chat', 'tip', 'subscription', 'system', 'emote'],
    default: 'chat'
  },
  deleted: {
    type: Boolean,
    default: false
  },
  deletedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
});

// Index for efficient querying
chatMessageSchema.index({ stream: 1, createdAt: -1 });

// Models
const User = mongoose.model('User', userSchema);
const Stream = mongoose.model('Stream', streamSchema);
const Transaction = mongoose.model('Transaction', transactionSchema);
const Notification = mongoose.model('Notification', notificationSchema);
const ChatMessage = mongoose.model('ChatMessage', chatMessageSchema);

// ==================== AUTH MIDDLEWARE ====================

const authenticateToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;

    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const decoded = jwt.verify(token, config.jwtSecret);
    const user = await User.findById(decoded.userId);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.banned && (!user.banExpires || user.banExpires > new Date())) {
      return res.status(403).json({ error: 'Account suspended', reason: user.banReason });
    }

    req.user = user;
    req.token = token;
    next();
  } catch (error) {
    if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({ error: 'Invalid token' });
    }
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expired' });
    }
    return res.status(500).json({ error: 'Authentication failed' });
  }
};

const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;

    if (token) {
      const decoded = jwt.verify(token, config.jwtSecret);
      req.user = await User.findById(decoded.userId);
    }
  } catch (error) {
    // Ignore auth errors for optional auth
  }
  next();
};

const requireRole = (...roles) => {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }
    next();
  };
};

// ==================== HELPER FUNCTIONS ====================

const generateStreamKey = () => {
  const prefix = 'sk_live_';
  const randomPart = crypto.randomBytes(24).toString('base64url');
  return prefix + randomPart;
};

const generateToken = (userId, expiresIn = config.jwtExpiresIn) => {
  return jwt.sign({ userId }, config.jwtSecret, { expiresIn });
};

const createIVSChannel = async (username) => {
  if (!process.env.AWS_ACCESS_KEY_ID) {
    console.log('AWS credentials not configured, skipping IVS channel creation');
    return null;
  }

  try {
    const params = {
      name: `seewhy-${username}-${Date.now()}`,
      latencyMode: 'LOW',
      type: 'STANDARD',
      authorized: false,
      tags: {
        platform: 'seewhy',
        username: username
      }
    };

    const channel = await ivs.createChannel(params).promise();
    const streamKey = await ivs.createStreamKey({
      channelArn: channel.channel.arn
    }).promise();

    return {
      arn: channel.channel.arn,
      playbackUrl: channel.channel.playbackUrl,
      ingestEndpoint: channel.channel.ingestEndpoint,
      streamKey: streamKey.streamKey.value
    };
  } catch (error) {
    console.error('IVS channel creation failed:', error.message);
    return null;
  }
};

const uploadToS3 = async (file, key, options = {}) => {
  if (!process.env.AWS_ACCESS_KEY_ID) {
    console.log('AWS credentials not configured, skipping S3 upload');
    return null;
  }

  try {
    const params = {
      Bucket: config.s3Bucket,
      Key: key,
      Body: file.buffer,
      ContentType: file.mimetype,
      ACL: options.private ? 'private' : 'public-read',
      CacheControl: 'max-age=31536000',
      ...options.metadata && { Metadata: options.metadata }
    };

    const result = await s3.upload(params).promise();
    return result.Location;
  } catch (error) {
    console.error('S3 upload failed:', error.message);
    throw new Error('File upload failed');
  }
};

const sanitizeUser = (user, includePrivate = false) => {
  const sanitized = {
    id: user._id,
    username: user.username,
    displayName: user.displayName || user.username,
    avatar: user.avatar,
    bio: user.bio,
    verified: user.verified,
    followerCount: user.followers?.length || 0,
    followingCount: user.following?.length || 0,
    stats: user.stats,
    createdAt: user.createdAt
  };

  if (includePrivate) {
    sanitized.email = user.email;
    sanitized.balance = user.balance;
    sanitized.totalEarnings = user.totalEarnings;
    sanitized.streamKey = user.streamKey;
    sanitized.subscriptionTier = user.subscriptionTier;
    sanitized.preferences = user.preferences;
    sanitized.paymentMethods = {
      cashApp: user.paymentMethods?.cashApp ? '***configured***' : null,
      venmo: user.paymentMethods?.venmo ? '***configured***' : null,
      zelle: user.paymentMethods?.zelle ? '***configured***' : null,
      stripe: user.paymentMethods?.stripe?.onboardingComplete || false
    };
  }

  return sanitized;
};

const createNotification = async (userId, type, title, message, options = {}) => {
  const notification = new Notification({
    user: userId,
    type,
    title,
    message,
    ...options
  });
  await notification.save();

  // Send real-time notification
  io.to(`user:${userId}`).emit('notification', {
    id: notification._id,
    type,
    title,
    message,
    timestamp: notification.createdAt
  });

  return notification;
};

// ==================== API ROUTES ====================

// Health & Metrics
app.get('/health', async (req, res) => {
  const mongoStatus = mongoose.connection.readyState === 1 ? 'connected' : 'disconnected';
  const redisStatus = redis?.status === 'ready' ? 'connected' : 'disconnected';

  const health = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    version: process.env.npm_package_version || '1.0.0',
    environment: config.nodeEnv,
    services: {
      mongodb: mongoStatus,
      redis: redisStatus
    }
  };

  const statusCode = mongoStatus === 'connected' ? 200 : 503;
  res.status(statusCode).json(health);
});

app.get('/metrics', async (req, res) => {
  try {
    res.set('Content-Type', promClient.register.contentType);
    res.end(await promClient.register.metrics());
  } catch (error) {
    res.status(500).json({ error: 'Failed to collect metrics' });
  }
});

app.get('/ready', async (req, res) => {
  const isReady = mongoose.connection.readyState === 1;
  res.status(isReady ? 200 : 503).json({ ready: isReady });
});

// ========== AUTH ROUTES ==========

app.post('/api/auth/register', async (req, res) => {
  try {
    const { username, email, password, displayName } = req.body;

    // Validation
    if (!username || !email || !password) {
      return res.status(400).json({ error: 'Username, email, and password are required' });
    }

    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    // Check existing user
    const existingUser = await User.findOne({
      $or: [
        { email: email.toLowerCase() },
        { username: username.toLowerCase() }
      ]
    });

    if (existingUser) {
      const field = existingUser.email === email.toLowerCase() ? 'Email' : 'Username';
      return res.status(400).json({ error: `${field} already in use` });
    }

    // Create user
    const streamKey = generateStreamKey();
    const user = new User({
      username: username.toLowerCase(),
      email: email.toLowerCase(),
      password,
      displayName: displayName || username,
      streamKey
    });

    await user.save();

    // Create IVS channel asynchronously
    createIVSChannel(username).then(async (ivsChannel) => {
      if (ivsChannel) {
        user.ivsChannel = ivsChannel;
        await user.save();
      }
    }).catch(console.error);

    const token = generateToken(user._id);

    res.status(201).json({
      message: 'Registration successful',
      token,
      user: sanitizeUser(user, true)
    });
  } catch (error) {
    console.error('Registration error:', error);
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(e => e.message);
      return res.status(400).json({ error: messages.join(', ') });
    }
    res.status(500).json({ error: 'Registration failed' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const user = await User.findOne({ email: email.toLowerCase() }).select('+password');

    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const isValidPassword = await user.comparePassword(password);
    if (!isValidPassword) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (user.banned && (!user.banExpires || user.banExpires > new Date())) {
      return res.status(403).json({
        error: 'Account suspended',
        reason: user.banReason,
        expires: user.banExpires
      });
    }

    // Update last login
    user.lastLogin = new Date();
    await user.save();

    const token = generateToken(user._id);

    res.json({
      message: 'Login successful',
      token,
      user: sanitizeUser(user, true)
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.get('/api/auth/me', authenticateToken, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    res.json({ user: sanitizeUser(user, true) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch user data' });
  }
});

app.post('/api/auth/refresh', authenticateToken, async (req, res) => {
  try {
    const token = generateToken(req.user._id);
    res.json({ token });
  } catch (error) {
    res.status(500).json({ error: 'Failed to refresh token' });
  }
});

app.post('/api/auth/logout', authenticateToken, async (req, res) => {
  // In a production system, you might want to blacklist the token
  res.json({ message: 'Logged out successfully' });
});

// ========== USER ROUTES ==========

app.get('/api/users/:username', optionalAuth, async (req, res) => {
  try {
    const user = await User.findOne({
      username: req.params.username.toLowerCase()
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const isOwner = req.user && req.user._id.equals(user._id);
    res.json({ user: sanitizeUser(user, isOwner) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch user' });
  }
});

app.get('/api/users/:username/streams', async (req, res) => {
  try {
    const { limit = 20, skip = 0, live } = req.query;

    const user = await User.findOne({ username: req.params.username.toLowerCase() });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const query = { host: user._id };
    if (live !== undefined) {
      query.live = live === 'true';
    }

    const streams = await Stream.find(query)
      .populate('host', 'username displayName avatar verified')
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip(parseInt(skip));

    const total = await Stream.countDocuments(query);

    res.json({ streams, total, hasMore: skip + streams.length < total });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch streams' });
  }
});

app.put('/api/users/profile', authenticateToken, upload.single('avatar'), async (req, res) => {
  try {
    const updates = {};
    const allowedFields = ['displayName', 'bio'];

    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updates[field] = req.body[field];
      }
    }

    if (req.file) {
      const avatarKey = `avatars/${req.user._id}/${Date.now()}.${req.file.mimetype.split('/')[1]}`;
      const avatarUrl = await uploadToS3(req.file, avatarKey);
      if (avatarUrl) {
        updates.avatar = avatarUrl;
      }
    }

    const user = await User.findByIdAndUpdate(
      req.user._id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    res.json({ user: sanitizeUser(user, true) });
  } catch (error) {
    console.error('Profile update error:', error);
    if (error.name === 'ValidationError') {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: 'Profile update failed' });
  }
});

app.put('/api/users/preferences', authenticateToken, async (req, res) => {
  try {
    const { notifications, privacy } = req.body;
    const updates = {};

    if (notifications) {
      updates['preferences.notifications'] = notifications;
    }
    if (privacy) {
      updates['preferences.privacy'] = privacy;
    }

    const user = await User.findByIdAndUpdate(
      req.user._id,
      { $set: updates },
      { new: true }
    );

    res.json({ preferences: user.preferences });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update preferences' });
  }
});

app.put('/api/users/payment-methods', authenticateToken, async (req, res) => {
  try {
    const { cashApp, venmo, zelle, paypal } = req.body;
    const updates = {};

    if (cashApp !== undefined) updates['paymentMethods.cashApp'] = cashApp;
    if (venmo !== undefined) updates['paymentMethods.venmo'] = venmo;
    if (zelle !== undefined) updates['paymentMethods.zelle'] = zelle;
    if (paypal !== undefined) updates['paymentMethods.paypal'] = paypal;

    await User.findByIdAndUpdate(req.user._id, { $set: updates });

    res.json({ message: 'Payment methods updated' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update payment methods' });
  }
});

app.post('/api/users/:userId/follow', authenticateToken, async (req, res) => {
  try {
    const targetUser = await User.findById(req.params.userId);
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (targetUser._id.equals(req.user._id)) {
      return res.status(400).json({ error: 'Cannot follow yourself' });
    }

    const isFollowing = req.user.following.some(id => id.equals(targetUser._id));

    if (isFollowing) {
      // Unfollow
      await User.findByIdAndUpdate(req.user._id, {
        $pull: { following: targetUser._id }
      });
      await User.findByIdAndUpdate(targetUser._id, {
        $pull: { followers: req.user._id }
      });
    } else {
      // Follow
      await User.findByIdAndUpdate(req.user._id, {
        $addToSet: { following: targetUser._id }
      });
      await User.findByIdAndUpdate(targetUser._id, {
        $addToSet: { followers: req.user._id }
      });

      // Create notification
      await createNotification(
        targetUser._id,
        'follow',
        'New Follower',
        `${req.user.displayName || req.user.username} started following you`,
        {
          link: `/users/${req.user.username}`,
          relatedUser: req.user._id
        }
      );
    }

    res.json({
      following: !isFollowing,
      followerCount: targetUser.followers.length + (isFollowing ? -1 : 1)
    });
  } catch (error) {
    console.error('Follow error:', error);
    res.status(500).json({ error: 'Follow action failed' });
  }
});

app.get('/api/users/:userId/followers', async (req, res) => {
  try {
    const { limit = 50, skip = 0 } = req.query;

    const user = await User.findById(req.params.userId)
      .populate({
        path: 'followers',
        select: 'username displayName avatar verified',
        options: {
          limit: parseInt(limit),
          skip: parseInt(skip)
        }
      });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({
      followers: user.followers,
      total: user.followers.length
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch followers' });
  }
});

app.post('/api/users/stream-key/regenerate', authenticateToken, async (req, res) => {
  try {
    const newStreamKey = generateStreamKey();
    await User.findByIdAndUpdate(req.user._id, { streamKey: newStreamKey });
    res.json({ streamKey: newStreamKey });
  } catch (error) {
    res.status(500).json({ error: 'Failed to regenerate stream key' });
  }
});

// ========== STREAM ROUTES ==========

app.get('/api/streams/live', optionalAuth, async (req, res) => {
  try {
    const { category, limit = 50, skip = 0, featured, sort = 'viewers' } = req.query;

    const query = { live: true };
    if (category) query.category = category;
    if (featured === 'true') query.featured = true;

    const sortOptions = {
      viewers: { viewers: -1 },
      newest: { startedAt: -1 },
      oldest: { startedAt: 1 }
    };

    const streams = await Stream.find(query)
      .populate('host', 'username displayName avatar verified')
      .sort(sortOptions[sort] || sortOptions.viewers)
      .limit(parseInt(limit))
      .skip(parseInt(skip));

    const total = await Stream.countDocuments(query);

    res.json({
      streams,
      total,
      hasMore: parseInt(skip) + streams.length < total
    });
  } catch (error) {
    console.error('Fetch live streams error:', error);
    res.status(500).json({ error: 'Failed to fetch streams' });
  }
});

app.get('/api/streams/categories', async (req, res) => {
  try {
    const categories = await Stream.aggregate([
      { $match: { live: true } },
      { $group: { _id: '$category', count: { $sum: 1 }, viewers: { $sum: '$viewers' } } },
      { $sort: { viewers: -1 } }
    ]);

    res.json({ categories });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch categories' });
  }
});

app.get('/api/streams/following', authenticateToken, async (req, res) => {
  try {
    const { limit = 50, skip = 0 } = req.query;

    const streams = await Stream.find({
      live: true,
      host: { $in: req.user.following }
    })
      .populate('host', 'username displayName avatar verified')
      .sort({ viewers: -1 })
      .limit(parseInt(limit))
      .skip(parseInt(skip));

    res.json({ streams });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch streams' });
  }
});

app.get('/api/streams/:streamId', optionalAuth, async (req, res) => {
  try {
    const stream = await Stream.findById(req.params.streamId)
      .populate('host', 'username displayName avatar verified bio followers')
      .populate('guests.user', 'username displayName avatar');

    if (!stream) {
      return res.status(404).json({ error: 'Stream not found' });
    }

    // Check if user is following the host
    let isFollowing = false;
    if (req.user) {
      isFollowing = req.user.following.some(id => id.equals(stream.host._id));
    }

    res.json({
      stream,
      isFollowing,
      hostFollowerCount: stream.host.followers?.length || 0
    });
  } catch (error) {
    console.error('Fetch stream error:', error);
    res.status(500).json({ error: 'Failed to fetch stream' });
  }
});

app.post('/api/streams/create', authenticateToken, async (req, res) => {
  try {
    const { title, description, category, type, tags, scheduledFor, settings } = req.body;

    if (!title) {
      return res.status(400).json({ error: 'Stream title is required' });
    }

    // Check for existing live stream
    const existingStream = await Stream.findOne({
      host: req.user._id,
      live: true
    });

    if (existingStream) {
      return res.status(400).json({
        error: 'You already have an active stream',
        streamId: existingStream._id
      });
    }

    const stream = new Stream({
      title,
      description,
      category: category || 'other',
      type: type || 'single',
      tags: tags?.slice(0, 10) || [],
      host: req.user._id,
      streamKey: req.user.streamKey,
      playbackUrl: req.user.ivsChannel?.playbackUrl,
      live: !scheduledFor,
      startedAt: scheduledFor ? null : new Date(),
      scheduledFor: scheduledFor ? new Date(scheduledFor) : null,
      settings: {
        chatEnabled: settings?.chatEnabled ?? true,
        slowMode: settings?.slowMode || 0,
        subscriberOnly: settings?.subscriberOnly || false,
        ageRestricted: settings?.ageRestricted || false,
        replayEnabled: settings?.replayEnabled ?? true
      }
    });

    await stream.save();

    // Update user stats
    await User.findByIdAndUpdate(req.user._id, {
      $inc: { 'stats.totalStreams': 1 },
      lastStreamAt: new Date()
    });

    // Cache stream data in Redis
    if (redis) {
      await redis.hset(`stream:${stream._id}`, {
        viewers: 0,
        hostId: req.user._id.toString(),
        title: stream.title
      });
      await redis.expire(`stream:${stream._id}`, 86400);
    }

    // Notify followers if going live immediately
    if (!scheduledFor && req.user.followers.length > 0) {
      const notifications = req.user.followers.map(followerId => ({
        user: followerId,
        type: 'stream_start',
        title: 'Stream Started',
        message: `${req.user.displayName || req.user.username} is now live: ${title}`,
        link: `/streams/${stream._id}`,
        relatedUser: req.user._id,
        relatedStream: stream._id
      }));

      await Notification.insertMany(notifications);

      // Send real-time notifications
      req.user.followers.forEach(followerId => {
        io.to(`user:${followerId}`).emit('stream-live', {
          streamId: stream._id,
          host: {
            username: req.user.username,
            displayName: req.user.displayName,
            avatar: req.user.avatar
          },
          title: stream.title
        });
      });
    }

    await stream.populate('host', 'username displayName avatar verified');

    res.status(201).json({
      message: scheduledFor ? 'Stream scheduled' : 'Stream started',
      stream
    });
  } catch (error) {
    console.error('Stream creation error:', error);
    if (error.name === 'ValidationError') {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: 'Failed to create stream' });
  }
});

app.patch('/api/streams/:streamId', authenticateToken, async (req, res) => {
  try {
    const stream = await Stream.findById(req.params.streamId);

    if (!stream) {
      return res.status(404).json({ error: 'Stream not found' });
    }

    if (!stream.host.equals(req.user._id) && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Not authorized' });
    }

    const allowedUpdates = ['title', 'description', 'category', 'tags', 'settings'];
    const updates = {};

    for (const field of allowedUpdates) {
      if (req.body[field] !== undefined) {
        updates[field] = req.body[field];
      }
    }

    const updatedStream = await Stream.findByIdAndUpdate(
      stream._id,
      { $set: updates },
      { new: true, runValidators: true }
    ).populate('host', 'username displayName avatar verified');

    res.json({ stream: updatedStream });
  } catch (error) {
    console.error('Stream update error:', error);
    res.status(500).json({ error: 'Failed to update stream' });
  }
});

app.patch('/api/streams/:streamId/end', authenticateToken, async (req, res) => {
  try {
    const stream = await Stream.findById(req.params.streamId);

    if (!stream) {
      return res.status(404).json({ error: 'Stream not found' });
    }

    if (!stream.host.equals(req.user._id) && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Not authorized' });
    }

    if (!stream.live) {
      return res.status(400).json({ error: 'Stream is not live' });
    }

    stream.live = false;
    stream.endedAt = new Date();
    stream.duration = Math.floor((stream.endedAt - stream.startedAt) / 1000);

    await stream.save();

    // Update user stats
    await User.findByIdAndUpdate(req.user._id, {
      $inc: {
        'stats.totalViewers': stream.totalViews,
        'stats.totalWatchTime': stream.duration * stream.viewers
      }
    });

    // Clear Redis cache
    if (redis) {
      await redis.del(`stream:${stream._id}`);
    }

    // Notify viewers
    io.to(`stream:${stream._id}`).emit('stream-ended', {
      streamId: stream._id,
      duration: stream.duration,
      peakViewers: stream.peakViewers
    });

    res.json({
      message: 'Stream ended',
      stream: {
        id: stream._id,
        duration: stream.duration,
        peakViewers: stream.peakViewers,
        totalViews: stream.totalViews
      }
    });
  } catch (error) {
    console.error('End stream error:', error);
    res.status(500).json({ error: 'Failed to end stream' });
  }
});

app.get('/api/streams/:streamId/chat', async (req, res) => {
  try {
    const { limit = 100, before } = req.query;

    const query = { stream: req.params.streamId, deleted: { $ne: true } };
    if (before) {
      query.createdAt = { $lt: new Date(before) };
    }

    const messages = await ChatMessage.find(query)
      .sort({ createdAt: -1 })
      .limit(parseInt(limit));

    res.json({ messages: messages.reverse() });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch chat messages' });
  }
});

// ========== PAYMENT ROUTES ==========

app.post('/api/payments/create-payment-intent', authenticateToken, async (req, res) => {
  try {
    const { amount, recipientId, message } = req.body;

    if (!amount || amount < config.minTipAmount) {
      return res.status(400).json({
        error: `Minimum tip amount is $${(config.minTipAmount / 100).toFixed(2)}`
      });
    }

    const recipient = await User.findById(recipientId);
    if (!recipient) {
      return res.status(404).json({ error: 'Recipient not found' });
    }

    const paymentIntent = await stripe.paymentIntents.create({
      amount,
      currency: 'usd',
      metadata: {
        senderId: req.user._id.toString(),
        recipientId: recipient._id.toString(),
        message: message?.substring(0, 200) || ''
      }
    });

    res.json({
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id
    });
  } catch (error) {
    console.error('Payment intent error:', error);
    res.status(500).json({ error: 'Failed to create payment' });
  }
});

app.post('/api/payments/tip', authenticateToken, async (req, res) => {
  try {
    const { recipientId, amount, message, paymentMethodId, streamId } = req.body;

    if (!recipientId || !amount || amount < config.minTipAmount) {
      return res.status(400).json({
        error: `Invalid tip. Minimum amount is $${(config.minTipAmount / 100).toFixed(2)}`
      });
    }

    const recipient = await User.findById(recipientId);
    if (!recipient) {
      return res.status(404).json({ error: 'Recipient not found' });
    }

    // Process Stripe payment
    let paymentIntent;
    try {
      paymentIntent = await stripe.paymentIntents.create({
        amount,
        currency: 'usd',
        payment_method: paymentMethodId,
        confirm: true,
        automatic_payment_methods: {
          enabled: true,
          allow_redirects: 'never'
        },
        description: `Tip to ${recipient.username}`,
        metadata: {
          senderId: req.user._id.toString(),
          recipientId: recipient._id.toString(),
          type: 'tip'
        }
      });
    } catch (stripeError) {
      console.error('Stripe error:', stripeError);
      return res.status(400).json({ error: stripeError.message });
    }

    // Calculate fees
    const platformFee = Math.floor(amount * config.platformFee);
    const netAmount = amount - platformFee;

    // Update recipient balance
    await User.findByIdAndUpdate(recipientId, {
      $inc: {
        balance: netAmount,
        totalEarnings: netAmount
      }
    });

    // Record transaction
    const transaction = new Transaction({
      type: 'tip',
      from: req.user._id,
      to: recipient._id,
      stream: streamId,
      amount,
      platformFee,
      netAmount,
      status: 'completed',
      paymentMethod: 'stripe',
      stripePaymentIntentId: paymentIntent.id,
      metadata: { message },
      processedAt: new Date()
    });
    await transaction.save();

    // Add to stream donations if applicable
    if (streamId) {
      await Stream.findByIdAndUpdate(streamId, {
        $push: {
          donations: {
            from: req.user._id,
            amount: netAmount,
            message,
            timestamp: new Date()
          }
        }
      });
    }

    // Create notification
    await createNotification(
      recipient._id,
      'tip',
      'New Tip!',
      `${req.user.displayName || req.user.username} tipped you $${(netAmount / 100).toFixed(2)}${message ? `: "${message}"` : ''}`,
      {
        link: '/wallet',
        relatedUser: req.user._id
      }
    );

    // Real-time notification
    io.to(`user:${recipient._id}`).emit('tip-received', {
      from: {
        username: req.user.username,
        displayName: req.user.displayName,
        avatar: req.user.avatar
      },
      amount: netAmount,
      message
    });

    // Broadcast to stream viewers if applicable
    if (streamId) {
      io.to(`stream:${streamId}`).emit('stream-tip', {
        from: req.user.displayName || req.user.username,
        amount: netAmount,
        message
      });
    }

    res.json({
      success: true,
      transaction: {
        id: transaction._id,
        amount,
        netAmount,
        platformFee
      }
    });
  } catch (error) {
    console.error('Tip error:', error);
    res.status(500).json({ error: 'Payment failed' });
  }
});

app.post('/api/payments/withdraw', authenticateToken, async (req, res) => {
  try {
    const { amount, method } = req.body;

    if (!amount || amount < config.minWithdrawal) {
      return res.status(400).json({
        error: `Minimum withdrawal is $${(config.minWithdrawal / 100).toFixed(2)}`
      });
    }

    if (req.user.balance < amount) {
      return res.status(400).json({ error: 'Insufficient balance' });
    }

    const validMethods = ['stripe', 'cashapp', 'venmo', 'zelle', 'paypal', 'bank'];
    if (!validMethods.includes(method)) {
      return res.status(400).json({ error: 'Invalid withdrawal method' });
    }

    // Check if payment method is configured
    if (method !== 'stripe' && !req.user.paymentMethods?.[method]) {
      return res.status(400).json({ error: `${method} not configured. Please add your ${method} details first.` });
    }

    // Deduct from balance
    await User.findByIdAndUpdate(req.user._id, {
      $inc: { balance: -amount, pendingBalance: amount }
    });

    // Create transaction
    const transaction = new Transaction({
      type: 'withdrawal',
      from: req.user._id,
      amount,
      netAmount: amount,
      status: 'pending',
      paymentMethod: method,
      metadata: {
        paymentInfo: method === 'stripe'
          ? req.user.paymentMethods?.stripe?.accountId
          : req.user.paymentMethods?.[method]
      }
    });
    await transaction.save();

    res.json({
      success: true,
      message: 'Withdrawal request submitted',
      transaction: {
        id: transaction._id,
        amount,
        status: 'pending',
        estimatedCompletion: '1-3 business days'
      }
    });
  } catch (error) {
    console.error('Withdrawal error:', error);
    res.status(500).json({ error: 'Withdrawal failed' });
  }
});

app.get('/api/payments/transactions', authenticateToken, async (req, res) => {
  try {
    const { limit = 50, skip = 0, type, status } = req.query;

    const query = {
      $or: [{ from: req.user._id }, { to: req.user._id }]
    };
    if (type) query.type = type;
    if (status) query.status = status;

    const transactions = await Transaction.find(query)
      .populate('from', 'username displayName avatar')
      .populate('to', 'username displayName avatar')
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip(parseInt(skip));

    const total = await Transaction.countDocuments(query);

    res.json({
      transactions,
      total,
      hasMore: parseInt(skip) + transactions.length < total
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

app.get('/api/payments/balance', authenticateToken, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);

    // Calculate monthly earnings
    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);

    const monthlyEarnings = await Transaction.aggregate([
      {
        $match: {
          to: req.user._id,
          type: 'tip',
          status: 'completed',
          createdAt: { $gte: startOfMonth }
        }
      },
      {
        $group: {
          _id: null,
          total: { $sum: '$netAmount' }
        }
      }
    ]);

    res.json({
      balance: user.balance,
      pendingBalance: user.pendingBalance || 0,
      totalEarnings: user.totalEarnings || 0,
      monthlyEarnings: monthlyEarnings[0]?.total || 0,
      formatted: {
        balance: `$${(user.balance / 100).toFixed(2)}`,
        pendingBalance: `$${((user.pendingBalance || 0) / 100).toFixed(2)}`,
        totalEarnings: `$${((user.totalEarnings || 0) / 100).toFixed(2)}`,
        monthlyEarnings: `$${((monthlyEarnings[0]?.total || 0) / 100).toFixed(2)}`
      }
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch balance' });
  }
});

// Stripe webhook
app.post('/api/payments/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];

  try {
    const event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );

    switch (event.type) {
      case 'payment_intent.succeeded':
        console.log('Payment succeeded:', event.data.object.id);
        break;
      case 'payment_intent.payment_failed':
        console.log('Payment failed:', event.data.object.id);
        await Transaction.findOneAndUpdate(
          { stripePaymentIntentId: event.data.object.id },
          { status: 'failed', failureReason: event.data.object.last_payment_error?.message }
        );
        break;
    }

    res.json({ received: true });
  } catch (error) {
    console.error('Webhook error:', error);
    res.status(400).json({ error: 'Webhook signature verification failed' });
  }
});

// ========== NOTIFICATION ROUTES ==========

app.get('/api/notifications', authenticateToken, async (req, res) => {
  try {
    const { limit = 50, skip = 0, unreadOnly } = req.query;

    const query = { user: req.user._id };
    if (unreadOnly === 'true') query.read = false;

    const notifications = await Notification.find(query)
      .populate('relatedUser', 'username displayName avatar')
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip(parseInt(skip));

    const unreadCount = await Notification.countDocuments({
      user: req.user._id,
      read: false
    });

    res.json({ notifications, unreadCount });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch notifications' });
  }
});

app.patch('/api/notifications/:notificationId/read', authenticateToken, async (req, res) => {
  try {
    const notification = await Notification.findOneAndUpdate(
      { _id: req.params.notificationId, user: req.user._id },
      { read: true },
      { new: true }
    );

    if (!notification) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    res.json({ notification });
  } catch (error) {
    res.status(500).json({ error: 'Failed to mark as read' });
  }
});

app.patch('/api/notifications/read-all', authenticateToken, async (req, res) => {
  try {
    await Notification.updateMany(
      { user: req.user._id, read: false },
      { read: true }
    );

    res.json({ message: 'All notifications marked as read' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to mark notifications as read' });
  }
});

app.delete('/api/notifications/:notificationId', authenticateToken, async (req, res) => {
  try {
    await Notification.findOneAndDelete({
      _id: req.params.notificationId,
      user: req.user._id
    });

    res.json({ message: 'Notification deleted' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete notification' });
  }
});

// ========== SEARCH ROUTES ==========

app.get('/api/search', async (req, res) => {
  try {
    const { q, type = 'all', limit = 20 } = req.query;

    if (!q || q.length < 2) {
      return res.status(400).json({ error: 'Search query must be at least 2 characters' });
    }

    const results = { users: [], streams: [] };

    if (type === 'all' || type === 'users') {
      results.users = await User.find({
        $or: [
          { username: { $regex: q, $options: 'i' } },
          { displayName: { $regex: q, $options: 'i' } }
        ]
      })
        .select('username displayName avatar verified followers')
        .limit(parseInt(limit));
    }

    if (type === 'all' || type === 'streams') {
      results.streams = await Stream.find({
        live: true,
        $or: [
          { title: { $regex: q, $options: 'i' } },
          { tags: { $in: [new RegExp(q, 'i')] } }
        ]
      })
        .populate('host', 'username displayName avatar verified')
        .limit(parseInt(limit));
    }

    res.json(results);
  } catch (error) {
    res.status(500).json({ error: 'Search failed' });
  }
});

// ========== WEBSOCKET HANDLERS ==========

io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);
  activeConnections.inc();

  // Authentication
  socket.on('authenticate', async (token) => {
    try {
      const decoded = jwt.verify(token, config.jwtSecret);
      const user = await User.findById(decoded.userId).select('username displayName avatar verified role');

      if (!user) {
        return socket.emit('auth-error', { message: 'User not found' });
      }

      socket.userId = decoded.userId;
      socket.user = user;
      socket.join(`user:${socket.userId}`);

      socket.emit('authenticated', {
        userId: socket.userId,
        username: user.username
      });

      console.log('Socket authenticated:', user.username);
    } catch (error) {
      socket.emit('auth-error', { message: 'Authentication failed' });
    }
  });

  // Join stream room
  socket.on('join-stream', async ({ streamId }) => {
    try {
      if (!streamId) return;

      socket.join(`stream:${streamId}`);
      socket.currentStream = streamId;

      // Increment viewer count
      let viewers = 1;
      if (redis) {
        viewers = await redis.hincrby(`stream:${streamId}`, 'viewers', 1);
      }

      // Update database
      const stream = await Stream.findById(streamId);
      if (stream && stream.live) {
        stream.viewers = parseInt(viewers);
        stream.totalViews += 1;
        if (stream.viewers > stream.peakViewers) {
          stream.peakViewers = stream.viewers;
        }
        await stream.save();

        streamViewers.set(parseInt(viewers));
      }

      // Broadcast to room
      io.to(`stream:${streamId}`).emit('viewer-update', {
        viewers: parseInt(viewers)
      });

      // Send recent chat history
      const recentChat = await ChatMessage.find({
        stream: streamId,
        deleted: { $ne: true }
      })
        .sort({ createdAt: -1 })
        .limit(50);

      socket.emit('chat-history', { messages: recentChat.reverse() });

    } catch (error) {
      console.error('Join stream error:', error);
    }
  });

  // Leave stream room
  socket.on('leave-stream', async ({ streamId }) => {
    try {
      if (!streamId) return;

      socket.leave(`stream:${streamId}`);

      // Decrement viewer count
      let viewers = 0;
      if (redis) {
        viewers = await redis.hincrby(`stream:${streamId}`, 'viewers', -1);
        viewers = Math.max(0, parseInt(viewers));
      }

      await Stream.findByIdAndUpdate(streamId, { viewers });

      io.to(`stream:${streamId}`).emit('viewer-update', { viewers });

      socket.currentStream = null;
    } catch (error) {
      console.error('Leave stream error:', error);
    }
  });

  // Chat message
  socket.on('chat-message', async ({ streamId, message }) => {
    try {
      if (!socket.userId || !socket.user) {
        return socket.emit('error', { message: 'Not authenticated' });
      }

      if (!message || message.trim().length === 0) {
        return;
      }

      // Check if user is banned from stream
      const stream = await Stream.findById(streamId);
      if (!stream) {
        return socket.emit('error', { message: 'Stream not found' });
      }

      const isBanned = stream.bannedUsers.some(
        ban => ban.user.equals(socket.userId)
      );
      if (isBanned) {
        return socket.emit('error', { message: 'You are banned from this chat' });
      }

      // Check slow mode
      if (stream.settings.slowMode > 0) {
        const lastMessage = await ChatMessage.findOne({
          stream: streamId,
          user: socket.userId
        }).sort({ createdAt: -1 });

        if (lastMessage) {
          const timeSinceLastMessage = Date.now() - lastMessage.createdAt.getTime();
          if (timeSinceLastMessage < stream.settings.slowMode * 1000) {
            return socket.emit('error', {
              message: `Slow mode enabled. Wait ${Math.ceil((stream.settings.slowMode * 1000 - timeSinceLastMessage) / 1000)} seconds`
            });
          }
        }
      }

      // Determine user role
      let role = 'viewer';
      if (stream.host.equals(socket.userId)) {
        role = 'host';
      } else if (stream.moderators.some(m => m.equals(socket.userId))) {
        role = 'moderator';
      }

      // Create chat message
      const chatMessage = new ChatMessage({
        stream: streamId,
        user: socket.userId,
        username: socket.user.displayName || socket.user.username,
        avatar: socket.user.avatar,
        verified: socket.user.verified,
        role,
        message: message.substring(0, 500)
      });
      await chatMessage.save();

      // Update stream message count
      await Stream.findByIdAndUpdate(streamId, {
        $inc: { chatMessageCount: 1 }
      });

      // Broadcast to room
      io.to(`stream:${streamId}`).emit('chat-message', {
        id: chatMessage._id,
        user: chatMessage.username,
        userId: socket.userId,
        avatar: chatMessage.avatar,
        verified: chatMessage.verified,
        role: chatMessage.role,
        message: chatMessage.message,
        timestamp: chatMessage.createdAt
      });

    } catch (error) {
      console.error('Chat message error:', error);
    }
  });

  // Delete chat message (moderator action)
  socket.on('delete-message', async ({ streamId, messageId }) => {
    try {
      if (!socket.userId) return;

      const stream = await Stream.findById(streamId);
      if (!stream) return;

      const isAuthorized = stream.host.equals(socket.userId) ||
        stream.moderators.some(m => m.equals(socket.userId)) ||
        socket.user?.role === 'admin';

      if (!isAuthorized) {
        return socket.emit('error', { message: 'Not authorized' });
      }

      await ChatMessage.findByIdAndUpdate(messageId, {
        deleted: true,
        deletedBy: socket.userId
      });

      io.to(`stream:${streamId}`).emit('message-deleted', { messageId });

    } catch (error) {
      console.error('Delete message error:', error);
    }
  });

  // Typing indicator
  socket.on('typing', ({ streamId, isTyping }) => {
    if (socket.user) {
      socket.to(`stream:${streamId}`).emit('user-typing', {
        userId: socket.userId,
        username: socket.user.username,
        isTyping
      });
    }
  });

  // Disconnect
  socket.on('disconnect', async () => {
    console.log('Client disconnected:', socket.id);
    activeConnections.dec();

    if (socket.currentStream) {
      try {
        let viewers = 0;
        if (redis) {
          viewers = await redis.hincrby(`stream:${socket.currentStream}`, 'viewers', -1);
          viewers = Math.max(0, parseInt(viewers));
        }

        await Stream.findByIdAndUpdate(socket.currentStream, { viewers });

        io.to(`stream:${socket.currentStream}`).emit('viewer-update', { viewers });
      } catch (error) {
        console.error('Disconnect cleanup error:', error);
      }
    }
  });
});

// ==================== ERROR HANDLING ====================

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    error: 'Not found',
    path: req.path
  });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);

  if (err.name === 'ValidationError') {
    return res.status(400).json({
      error: 'Validation failed',
      details: Object.values(err.errors).map(e => e.message)
    });
  }

  if (err.name === 'CastError') {
    return res.status(400).json({ error: 'Invalid ID format' });
  }

  if (err.code === 11000) {
    const field = Object.keys(err.keyValue)[0];
    return res.status(400).json({ error: `${field} already exists` });
  }

  res.status(500).json({
    error: config.nodeEnv === 'production'
      ? 'Internal server error'
      : err.message
  });
});

// ==================== DATABASE & SERVER START ====================

const startServer = async () => {
  try {
    // Connect to MongoDB
    await mongoose.connect(config.mongodbUri, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
    });
    console.log('MongoDB: Connected');

    // Create indexes
    await User.createIndexes();
    await Stream.createIndexes();
    await Transaction.createIndexes();
    await Notification.createIndexes();
    await ChatMessage.createIndexes();
    console.log('MongoDB: Indexes created');

    // Connect to Redis
    await initRedis();

    // Start HTTP server
    server.listen(config.port, '0.0.0.0', () => {
      console.log(`Server: Running on port ${config.port}`);
      console.log(`Environment: ${config.nodeEnv}`);
      console.log('SeeWhy LIVE API ready');
    });

  } catch (error) {
    console.error('Startup failed:', error);
    process.exit(1);
  }
};

// Graceful shutdown
const shutdown = async (signal) => {
  console.log(`${signal} received, shutting down gracefully`);

  server.close(async () => {
    console.log('HTTP server closed');

    try {
      await mongoose.connection.close();
      console.log('MongoDB connection closed');

      if (redis) {
        await redis.quit();
        console.log('Redis connection closed');
      }

      process.exit(0);
    } catch (error) {
      console.error('Error during shutdown:', error);
      process.exit(1);
    }
  });

  // Force close after 30 seconds
  setTimeout(() => {
    console.error('Forced shutdown after timeout');
    process.exit(1);
  }, 30000);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

// Start the server
startServer();

module.exports = { app, server, io };
