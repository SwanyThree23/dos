// SeeWhy LIVE - Premium Design Edition
// Enterprise-grade React frontend with earth tones aesthetic

import React, { useState, useEffect, useRef, useCallback, createContext, useContext } from 'react';
import io from 'socket.io-client';
import './index.css';

// ==================== CONFIGURATION ====================

const API_URL = import.meta.env.VITE_API_URL || window.location.origin;
const WS_URL = import.meta.env.VITE_WS_URL || window.location.origin;

// ==================== CONTEXT ====================

const AuthContext = createContext(null);
const SocketContext = createContext(null);

export const useAuth = () => useContext(AuthContext);
export const useSocket = () => useContext(SocketContext);

// ==================== API CLIENT ====================

class APIClient {
  constructor() {
    this.baseURL = API_URL;
    this.token = localStorage.getItem('token');
  }

  setToken(token) {
    this.token = token;
    localStorage.setItem('token', token);
  }

  clearToken() {
    this.token = null;
    localStorage.removeItem('token');
  }

  async request(endpoint, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(this.token && { Authorization: `Bearer ${this.token}` }),
      ...options.headers,
    };

    try {
      const response = await fetch(`${this.baseURL}${endpoint}`, {
        ...options,
        headers,
      });

      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || `Request failed: ${response.status}`);
      }

      return response.json();
    } catch (error) {
      if (error.message === 'Failed to fetch') {
        throw new Error('Network error. Please check your connection.');
      }
      throw error;
    }
  }

  // Auth
  async register(data) {
    const result = await this.request('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(data),
    });
    this.setToken(result.token);
    return result;
  }

  async login(email, password) {
    const result = await this.request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    this.setToken(result.token);
    return result;
  }

  async getMe() {
    return this.request('/api/auth/me');
  }

  async logout() {
    try {
      await this.request('/api/auth/logout', { method: 'POST' });
    } finally {
      this.clearToken();
    }
  }

  // Streams
  async getLiveStreams(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/api/streams/live${query ? `?${query}` : ''}`);
  }

  async getStream(streamId) {
    return this.request(`/api/streams/${streamId}`);
  }

  async createStream(data) {
    return this.request('/api/streams/create', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateStream(streamId, data) {
    return this.request(`/api/streams/${streamId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  async endStream(streamId) {
    return this.request(`/api/streams/${streamId}/end`, { method: 'PATCH' });
  }

  // Users
  async getUser(username) {
    return this.request(`/api/users/${username}`);
  }

  async updateProfile(data) {
    return this.request('/api/users/profile', {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async followUser(userId) {
    return this.request(`/api/users/${userId}/follow`, { method: 'POST' });
  }

  // Payments
  async sendTip(recipientId, amount, message, paymentMethodId, streamId) {
    return this.request('/api/payments/tip', {
      method: 'POST',
      body: JSON.stringify({ recipientId, amount, message, paymentMethodId, streamId }),
    });
  }

  async getBalance() {
    return this.request('/api/payments/balance');
  }

  async getTransactions(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/api/payments/transactions${query ? `?${query}` : ''}`);
  }

  async withdraw(amount, method) {
    return this.request('/api/payments/withdraw', {
      method: 'POST',
      body: JSON.stringify({ amount, method }),
    });
  }

  // Notifications
  async getNotifications(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/api/notifications${query ? `?${query}` : ''}`);
  }

  async markNotificationRead(notificationId) {
    return this.request(`/api/notifications/${notificationId}/read`, { method: 'PATCH' });
  }

  async markAllNotificationsRead() {
    return this.request('/api/notifications/read-all', { method: 'PATCH' });
  }

  // Search
  async search(query, type = 'all') {
    return this.request(`/api/search?q=${encodeURIComponent(query)}&type=${type}`);
  }
}

const api = new APIClient();

// ==================== MAIN APP ====================

export default function App() {
  const [user, setUser] = useState(null);
  const [page, setPage] = useState('home');
  const [pageParams, setPageParams] = useState({});
  const [loading, setLoading] = useState(true);
  const [socket, setSocket] = useState(null);
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);

  // Initialize auth
  useEffect(() => {
    const initAuth = async () => {
      const token = localStorage.getItem('token');
      if (token) {
        try {
          const { user } = await api.getMe();
          setUser(user);
        } catch (error) {
          api.clearToken();
        }
      }
      setLoading(false);
    };
    initAuth();
  }, []);

  // Initialize socket
  useEffect(() => {
    if (user) {
      const newSocket = io(WS_URL, {
        transports: ['websocket', 'polling'],
        reconnection: true,
        reconnectionAttempts: 5,
        reconnectionDelay: 1000,
      });

      newSocket.on('connect', () => {
        console.log('Socket connected');
        newSocket.emit('authenticate', localStorage.getItem('token'));
      });

      newSocket.on('authenticated', (data) => {
        console.log('Socket authenticated:', data);
      });

      newSocket.on('notification', (notification) => {
        setNotifications((prev) => [notification, ...prev]);
        setUnreadCount((prev) => prev + 1);
      });

      newSocket.on('tip-received', (tip) => {
        // Show tip notification
        console.log('Tip received:', tip);
      });

      setSocket(newSocket);

      return () => {
        newSocket.disconnect();
      };
    }
  }, [user]);

  // Load notifications
  useEffect(() => {
    if (user) {
      api.getNotifications({ limit: 20 }).then(({ notifications, unreadCount }) => {
        setNotifications(notifications);
        setUnreadCount(unreadCount);
      }).catch(console.error);
    }
  }, [user]);

  const navigate = useCallback((newPage, params = {}) => {
    setPage(newPage);
    setPageParams(params);
    window.scrollTo(0, 0);
  }, []);

  const handleLogin = useCallback((userData) => {
    setUser(userData);
    navigate('home');
  }, [navigate]);

  const handleLogout = useCallback(async () => {
    await api.logout();
    setUser(null);
    setSocket(null);
    setNotifications([]);
    setUnreadCount(0);
    navigate('home');
  }, [navigate]);

  if (loading) {
    return <LoadingScreen />;
  }

  return (
    <AuthContext.Provider value={{ user, setUser, handleLogin, handleLogout }}>
      <SocketContext.Provider value={socket}>
        <div className="app">
          <BackgroundEffect />
          <Navigation
            user={user}
            onNavigate={navigate}
            onLogout={handleLogout}
            unreadCount={unreadCount}
          />
          <main className="main-content">
            {page === 'home' && <HomePage user={user} onNavigate={navigate} />}
            {page === 'login' && <LoginPage onLogin={handleLogin} onNavigate={navigate} />}
            {page === 'register' && <RegisterPage onRegister={handleLogin} onNavigate={navigate} />}
            {page === 'go-live' && user && <GoLivePage user={user} onNavigate={navigate} />}
            {page === 'wallet' && user && <WalletPage user={user} />}
            {page === 'profile' && user && <ProfilePage user={user} onNavigate={navigate} />}
            {page === 'notifications' && user && (
              <NotificationsPage
                notifications={notifications}
                setNotifications={setNotifications}
                setUnreadCount={setUnreadCount}
              />
            )}
            {page === 'stream' && (
              <StreamPage
                streamId={pageParams.streamId}
                user={user}
                onNavigate={navigate}
              />
            )}
            {page === 'user' && (
              <UserProfilePage
                username={pageParams.username}
                currentUser={user}
                onNavigate={navigate}
              />
            )}
          </main>
          <Footer onNavigate={navigate} />
        </div>
      </SocketContext.Provider>
    </AuthContext.Provider>
  );
}

// ==================== COMPONENTS ====================

function BackgroundEffect() {
  return (
    <div className="bg-effect">
      <div className="gradient-orb orb-1"></div>
      <div className="gradient-orb orb-2"></div>
      <div className="gradient-orb orb-3"></div>
      <div className="grain"></div>
    </div>
  );
}

function LoadingScreen() {
  return (
    <div className="loading-screen">
      <div className="loading-logo">
        <div className="pulse-ring"></div>
        <div className="pulse-ring" style={{ animationDelay: '0.5s' }}></div>
        <span className="logo-text">SeeWhy</span>
      </div>
    </div>
  );
}

function Navigation({ user, onNavigate, onLogout, unreadCount }) {
  const [scrolled, setScrolled] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState(null);

  useEffect(() => {
    const handleScroll = () => setScrolled(window.scrollY > 20);
    window.addEventListener('scroll', handleScroll);
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  const handleSearch = async (e) => {
    e.preventDefault();
    if (searchQuery.length < 2) return;
    try {
      const results = await api.search(searchQuery);
      setSearchResults(results);
    } catch (error) {
      console.error('Search error:', error);
    }
  };

  return (
    <nav className={`navbar ${scrolled ? 'scrolled' : ''}`}>
      <div className="nav-container">
        <div className="nav-brand" onClick={() => onNavigate('home')}>
          <div className="logo-icon">
            <div className="icon-dot"></div>
          </div>
          <span className="brand-text">SeeWhy</span>
          <span className="brand-live">LIVE</span>
        </div>

        <div className="nav-search">
          <form onSubmit={handleSearch}>
            <input
              type="text"
              placeholder="Search streams, creators..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onFocus={() => setSearchOpen(true)}
            />
            <button type="submit" className="search-btn">
              <span>&#128269;</span>
            </button>
          </form>
          {searchOpen && searchResults && (
            <div className="search-dropdown">
              {searchResults.users?.length > 0 && (
                <div className="search-section">
                  <h4>Creators</h4>
                  {searchResults.users.map((u) => (
                    <div
                      key={u._id}
                      className="search-item"
                      onClick={() => {
                        onNavigate('user', { username: u.username });
                        setSearchOpen(false);
                        setSearchQuery('');
                      }}
                    >
                      <div className="search-avatar">
                        {u.avatar ? <img src={u.avatar} alt={u.username} /> : u.username[0]}
                      </div>
                      <span>{u.displayName || u.username}</span>
                      {u.verified && <span className="verified-badge">&#10003;</span>}
                    </div>
                  ))}
                </div>
              )}
              {searchResults.streams?.length > 0 && (
                <div className="search-section">
                  <h4>Live Streams</h4>
                  {searchResults.streams.map((s) => (
                    <div
                      key={s._id}
                      className="search-item"
                      onClick={() => {
                        onNavigate('stream', { streamId: s._id });
                        setSearchOpen(false);
                        setSearchQuery('');
                      }}
                    >
                      <span className="live-dot small"></span>
                      <span>{s.title}</span>
                    </div>
                  ))}
                </div>
              )}
              {!searchResults.users?.length && !searchResults.streams?.length && (
                <div className="search-empty">No results found</div>
              )}
            </div>
          )}
        </div>

        <div className="nav-links">
          <button className="nav-btn" onClick={() => onNavigate('home')}>
            <span className="btn-icon">&#127968;</span>
            <span>Home</span>
          </button>

          {user && (
            <>
              <button
                className="nav-btn nav-btn-primary"
                onClick={() => onNavigate('go-live')}
              >
                <span className="btn-icon">&#128225;</span>
                <span>Go Live</span>
                <div className="btn-glow"></div>
              </button>

              <button
                className="nav-btn nav-notifications"
                onClick={() => onNavigate('notifications')}
              >
                <span className="btn-icon">&#128276;</span>
                {unreadCount > 0 && <span className="notification-badge">{unreadCount}</span>}
              </button>

              <button className="nav-btn nav-wallet" onClick={() => onNavigate('wallet')}>
                <span className="btn-icon">&#128142;</span>
                <span className="wallet-amount">
                  ${((user.balance || 0) / 100).toFixed(2)}
                </span>
              </button>

              <div className="user-menu">
                <div className="user-avatar" onClick={() => setMenuOpen(!menuOpen)}>
                  {user.avatar ? (
                    <img src={user.avatar} alt={user.username} />
                  ) : (
                    <span>{user.username[0].toUpperCase()}</span>
                  )}
                  <div className="status-indicator"></div>
                </div>
                {menuOpen && (
                  <div className="user-dropdown">
                    <div className="dropdown-header">
                      <span className="dropdown-username">{user.displayName || user.username}</span>
                      {user.verified && <span className="verified-badge">&#10003;</span>}
                    </div>
                    <button
                      className="dropdown-btn"
                      onClick={() => {
                        onNavigate('profile');
                        setMenuOpen(false);
                      }}
                    >
                      <span>&#128100;</span> Profile
                    </button>
                    <button
                      className="dropdown-btn"
                      onClick={() => {
                        onNavigate('wallet');
                        setMenuOpen(false);
                      }}
                    >
                      <span>&#128176;</span> Wallet
                    </button>
                    <hr />
                    <button className="dropdown-btn logout" onClick={onLogout}>
                      <span>&#128682;</span> Logout
                    </button>
                  </div>
                )}
              </div>
            </>
          )}

          {!user && (
            <>
              <button className="nav-btn" onClick={() => onNavigate('login')}>
                Login
              </button>
              <button
                className="nav-btn nav-btn-primary"
                onClick={() => onNavigate('register')}
              >
                <span>Sign Up</span>
                <div className="btn-glow"></div>
              </button>
            </>
          )}
        </div>
      </div>
    </nav>
  );
}

function Footer({ onNavigate }) {
  return (
    <footer className="footer">
      <div className="footer-container">
        <div className="footer-brand">
          <div className="logo-icon small">
            <div className="icon-dot"></div>
          </div>
          <span className="brand-text">SeeWhy</span>
          <span className="brand-live">LIVE</span>
        </div>
        <div className="footer-links">
          <a href="#" onClick={() => onNavigate('home')}>Home</a>
          <a href="#">About</a>
          <a href="#">Terms</a>
          <a href="#">Privacy</a>
          <a href="#">Support</a>
        </div>
        <div className="footer-copy">
          &copy; {new Date().getFullYear()} SeeWhy LIVE. All rights reserved.
        </div>
      </div>
    </footer>
  );
}

// ==================== PAGES ====================

function HomePage({ user, onNavigate }) {
  const [streams, setStreams] = useState([]);
  const [loading, setLoading] = useState(true);
  const [category, setCategory] = useState('');
  const [categories] = useState([
    { id: '', name: 'All' },
    { id: 'gaming', name: 'Gaming' },
    { id: 'music', name: 'Music' },
    { id: 'talk', name: 'Talk Shows' },
    { id: 'creative', name: 'Creative' },
    { id: 'sports', name: 'Sports' },
    { id: 'education', name: 'Education' },
  ]);

  useEffect(() => {
    setLoading(true);
    api.getLiveStreams({ category: category || undefined })
      .then(({ streams }) => setStreams(streams))
      .catch(console.error)
      .finally(() => setLoading(false));
  }, [category]);

  return (
    <div className="home-page">
      <div className="hero-section">
        <h1 className="hero-title">
          <span className="title-line">Live Now</span>
          <span className="title-accent">Broadcasting</span>
        </h1>
        <div className="hero-stats">
          <div className="stat-item">
            <span className="stat-value">{streams.length}</span>
            <span className="stat-label">Live Streams</span>
          </div>
          <div className="stat-divider"></div>
          <div className="stat-item">
            <span className="stat-value">
              {streams.reduce((sum, s) => sum + (s.viewers || 0), 0).toLocaleString()}
            </span>
            <span className="stat-label">Watching Now</span>
          </div>
        </div>
      </div>

      <div className="category-tabs">
        {categories.map((cat) => (
          <button
            key={cat.id}
            className={`category-tab ${category === cat.id ? 'active' : ''}`}
            onClick={() => setCategory(cat.id)}
          >
            {cat.name}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="streams-loading">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <StreamSkeleton key={i} delay={i * 0.1} />
          ))}
        </div>
      ) : (
        <div className="stream-grid">
          {streams.map((stream, idx) => (
            <StreamCard
              key={stream._id}
              stream={stream}
              index={idx}
              onNavigate={onNavigate}
            />
          ))}
        </div>
      )}

      {!loading && streams.length === 0 && (
        <div className="empty-state">
          <div className="empty-icon">&#128225;</div>
          <h2>No Live Streams</h2>
          <p>Be the first to go live{category ? ` in ${category}` : ''}</p>
          {user && (
            <button className="cta-btn" onClick={() => onNavigate('go-live')}>
              Start Broadcasting
              <div className="btn-glow"></div>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function StreamSkeleton({ delay }) {
  return (
    <div className="stream-card skeleton" style={{ animationDelay: `${delay}s` }}>
      <div className="skeleton-thumbnail"></div>
      <div className="skeleton-content">
        <div className="skeleton-line"></div>
        <div className="skeleton-line short"></div>
      </div>
    </div>
  );
}

function StreamCard({ stream, index, onNavigate }) {
  return (
    <div
      className="stream-card"
      onClick={() => onNavigate('stream', { streamId: stream._id })}
      style={{ animationDelay: `${index * 0.05}s` }}
    >
      <div className="card-thumbnail">
        {stream.thumbnail ? (
          <img src={stream.thumbnail} alt={stream.title} />
        ) : (
          <div className="thumbnail-placeholder">
            <div className="placeholder-icon">&#127909;</div>
          </div>
        )}
        <div className="thumbnail-overlay">
          <div className="live-badge">
            <span className="live-dot"></span>
            LIVE
          </div>
          <div className="viewer-badge">
            <span className="viewer-icon">&#128065;</span>
            {stream.viewers?.toLocaleString() || 0}
          </div>
        </div>
        <div className="card-glow"></div>
      </div>

      <div className="card-content">
        <h3 className="card-title">{stream.title}</h3>
        <div className="card-meta">
          <div className="host-info">
            <span className="host-name">{stream.host?.displayName || stream.host?.username}</span>
            {stream.host?.verified && <span className="verified-badge">&#10003;</span>}
          </div>
          {stream.category && <span className="category-tag">{stream.category}</span>}
        </div>
      </div>
    </div>
  );
}

function StreamPage({ streamId, user, onNavigate }) {
  const socket = useSocket();
  const [stream, setStream] = useState(null);
  const [viewers, setViewers] = useState(0);
  const [chat, setChat] = useState([]);
  const [message, setMessage] = useState('');
  const [isFollowing, setIsFollowing] = useState(false);
  const [showTipModal, setShowTipModal] = useState(false);
  const chatEndRef = useRef(null);

  useEffect(() => {
    api.getStream(streamId)
      .then(({ stream, isFollowing }) => {
        setStream(stream);
        setViewers(stream.viewers || 0);
        setIsFollowing(isFollowing);
      })
      .catch(console.error);
  }, [streamId]);

  useEffect(() => {
    if (socket && streamId) {
      socket.emit('join-stream', { streamId });

      socket.on('viewer-update', ({ viewers }) => setViewers(viewers));

      socket.on('chat-history', ({ messages }) => setChat(messages));

      socket.on('chat-message', (msg) => {
        setChat((prev) => [...prev, msg]);
        setTimeout(() => chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 100);
      });

      socket.on('stream-tip', (tip) => {
        // Display tip animation
        console.log('Stream tip:', tip);
      });

      socket.on('stream-ended', () => {
        setStream((prev) => prev ? { ...prev, live: false } : null);
      });

      return () => {
        socket.emit('leave-stream', { streamId });
        socket.off('viewer-update');
        socket.off('chat-history');
        socket.off('chat-message');
        socket.off('stream-tip');
        socket.off('stream-ended');
      };
    }
  }, [socket, streamId]);

  const sendMessage = () => {
    if (!message.trim() || !user || !socket) return;
    socket.emit('chat-message', { streamId, message: message.trim() });
    setMessage('');
  };

  const handleFollow = async () => {
    if (!user || !stream) return;
    try {
      const { following } = await api.followUser(stream.host._id);
      setIsFollowing(following);
    } catch (error) {
      console.error('Follow error:', error);
    }
  };

  if (!stream) return <LoadingScreen />;

  return (
    <div className="stream-page">
      <div className="stream-main">
        <div className="video-container">
          <div className="video-player">
            {stream.playbackUrl && stream.live ? (
              <video controls autoPlay muted playsInline>
                <source src={stream.playbackUrl} type="application/x-mpegURL" />
                Your browser does not support HLS playback.
              </video>
            ) : (
              <div className="video-placeholder">
                <div className="pulse-ring"></div>
                <span>{stream.live ? 'Connecting...' : 'Stream Ended'}</span>
              </div>
            )}
          </div>

          <div className="stream-info-bar">
            <div className="info-left">
              <h1 className="stream-title">{stream.title}</h1>
              <div className="stream-meta">
                {stream.live && (
                  <div className="live-indicator">
                    <span className="live-dot pulsing"></span>
                    LIVE
                  </div>
                )}
                <div className="viewer-count">
                  <span className="viewer-icon">&#128065;</span>
                  <span className="count-number">{viewers.toLocaleString()}</span>
                  <span className="count-label">watching</span>
                </div>
              </div>
            </div>

            <div className="info-right">
              <div
                className="host-profile"
                onClick={() => onNavigate('user', { username: stream.host?.username })}
              >
                <div className="host-avatar">
                  {stream.host?.avatar ? (
                    <img src={stream.host.avatar} alt={stream.host.username} />
                  ) : (
                    <span>{stream.host?.username[0].toUpperCase()}</span>
                  )}
                </div>
                <div className="host-details">
                  <span className="host-name">
                    {stream.host?.displayName || stream.host?.username}
                  </span>
                  {stream.host?.verified && <span className="verified-badge">&#10003;</span>}
                </div>
              </div>
              {user && !stream.host?._id?.equals?.(user.id) && (
                <>
                  <button
                    className={`follow-btn ${isFollowing ? 'following' : ''}`}
                    onClick={handleFollow}
                  >
                    {isFollowing ? 'Following' : '+ Follow'}
                  </button>
                  <button className="tip-btn" onClick={() => setShowTipModal(true)}>
                    &#128176; Tip
                  </button>
                </>
              )}
            </div>
          </div>

          {stream.description && (
            <div className="stream-description">
              <p>{stream.description}</p>
            </div>
          )}
        </div>
      </div>

      <div className="chat-panel">
        <div className="chat-header">
          <h3>Live Chat</h3>
          <span className="chat-count">{chat.length} messages</span>
        </div>

        <div className="chat-messages">
          {chat.map((msg, i) => (
            <div key={msg.id || i} className="chat-msg">
              <div className="msg-avatar">
                {msg.avatar ? <img src={msg.avatar} alt={msg.user} /> : <span>{msg.user?.[0]}</span>}
              </div>
              <div className="msg-content">
                <div className="msg-header">
                  <span className="msg-username">{msg.user}</span>
                  {msg.verified && <span className="verified-badge mini">&#10003;</span>}
                  {msg.role === 'host' && <span className="role-badge host">HOST</span>}
                  {msg.role === 'moderator' && <span className="role-badge mod">MOD</span>}
                </div>
                <p className="msg-text">{msg.message}</p>
              </div>
            </div>
          ))}
          <div ref={chatEndRef} />
        </div>

        {user ? (
          <div className="chat-input">
            <input
              type="text"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              onKeyPress={(e) => e.key === 'Enter' && sendMessage()}
              placeholder="Send a message..."
              maxLength={500}
            />
            <button onClick={sendMessage} className="send-btn">
              &#10148;
            </button>
          </div>
        ) : (
          <div className="chat-login-prompt">
            <p>Login to join the conversation</p>
            <button className="login-btn" onClick={() => onNavigate('login')}>
              Sign In
            </button>
          </div>
        )}
      </div>

      {showTipModal && (
        <TipModal
          recipient={stream.host}
          streamId={stream._id}
          onClose={() => setShowTipModal(false)}
        />
      )}
    </div>
  );
}

function TipModal({ recipient, streamId, onClose }) {
  const [amount, setAmount] = useState(500);
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState(false);

  const presetAmounts = [100, 500, 1000, 2500, 5000, 10000];

  const handleTip = async () => {
    setLoading(true);
    try {
      // In production, this would integrate with Stripe Elements
      await api.sendTip(recipient._id, amount, message, 'mock_payment_method', streamId);
      setSuccess(true);
      setTimeout(onClose, 2000);
    } catch (error) {
      alert(error.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content tip-modal" onClick={(e) => e.stopPropagation()}>
        <button className="modal-close" onClick={onClose}>&#10005;</button>

        {success ? (
          <div className="tip-success">
            <div className="success-icon">&#127881;</div>
            <h3>Tip Sent!</h3>
            <p>Thank you for supporting {recipient.displayName || recipient.username}!</p>
          </div>
        ) : (
          <>
            <h2>Send a Tip</h2>
            <p className="tip-recipient">
              To: <strong>{recipient.displayName || recipient.username}</strong>
            </p>

            <div className="tip-amounts">
              {presetAmounts.map((preset) => (
                <button
                  key={preset}
                  className={`tip-amount-btn ${amount === preset ? 'active' : ''}`}
                  onClick={() => setAmount(preset)}
                >
                  ${(preset / 100).toFixed(2)}
                </button>
              ))}
            </div>

            <div className="tip-custom">
              <label>Custom Amount</label>
              <div className="custom-input">
                <span>$</span>
                <input
                  type="number"
                  value={(amount / 100).toFixed(2)}
                  onChange={(e) => setAmount(Math.max(100, Math.floor(parseFloat(e.target.value) * 100)))}
                  min="1"
                  step="0.01"
                />
              </div>
            </div>

            <div className="tip-message">
              <label>Message (optional)</label>
              <textarea
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="Say something nice..."
                maxLength={200}
              />
            </div>

            <button
              className="tip-submit-btn"
              onClick={handleTip}
              disabled={loading || amount < 100}
            >
              {loading ? 'Processing...' : `Send $${(amount / 100).toFixed(2)}`}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function LoginPage({ onLogin, onNavigate }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const { user } = await api.login(email, password);
      onLogin(user);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-container">
        <div className="auth-card">
          <div className="auth-header">
            <h2>Welcome Back</h2>
            <p>Enter your credentials to continue</p>
          </div>

          {error && (
            <div className="error-banner">
              <span className="error-icon">&#9888;</span>
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="auth-form">
            <div className="form-group">
              <label>Email</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                required
              />
            </div>

            <div className="form-group">
              <label>Password</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter your password"
                required
              />
            </div>

            <button type="submit" className="auth-submit" disabled={loading}>
              {loading ? (
                <>
                  <span className="spinner"></span> Logging in...
                </>
              ) : (
                'Login'
              )}
              <div className="btn-glow"></div>
            </button>
          </form>

          <div className="auth-footer">
            <span>Don't have an account?</span>
            <button onClick={() => onNavigate('register')} className="link-btn">
              Sign up
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function RegisterPage({ onRegister, onNavigate }) {
  const [formData, setFormData] = useState({
    username: '',
    email: '',
    password: '',
    confirmPassword: '',
  });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    if (formData.password !== formData.confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    if (formData.password.length < 8) {
      setError('Password must be at least 8 characters');
      return;
    }

    setLoading(true);
    try {
      const { user } = await api.register({
        username: formData.username,
        email: formData.email,
        password: formData.password,
      });
      onRegister(user);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-container">
        <div className="auth-card">
          <div className="auth-header">
            <h2>Create Account</h2>
            <p>Start broadcasting in seconds</p>
          </div>

          {error && (
            <div className="error-banner">
              <span className="error-icon">&#9888;</span>
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="auth-form">
            <div className="form-group">
              <label>Username</label>
              <input
                type="text"
                value={formData.username}
                onChange={(e) => setFormData({ ...formData, username: e.target.value })}
                placeholder="yourname"
                pattern="^[a-zA-Z0-9_]+$"
                title="Letters, numbers, and underscores only"
                required
              />
            </div>

            <div className="form-group">
              <label>Email</label>
              <input
                type="email"
                value={formData.email}
                onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                placeholder="you@example.com"
                required
              />
            </div>

            <div className="form-group">
              <label>Password</label>
              <input
                type="password"
                value={formData.password}
                onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                placeholder="At least 8 characters"
                minLength={8}
                required
              />
            </div>

            <div className="form-group">
              <label>Confirm Password</label>
              <input
                type="password"
                value={formData.confirmPassword}
                onChange={(e) => setFormData({ ...formData, confirmPassword: e.target.value })}
                placeholder="Confirm your password"
                required
              />
            </div>

            <button type="submit" className="auth-submit" disabled={loading}>
              {loading ? (
                <>
                  <span className="spinner"></span> Creating...
                </>
              ) : (
                'Sign Up'
              )}
              <div className="btn-glow"></div>
            </button>
          </form>

          <div className="auth-footer">
            <span>Already have an account?</span>
            <button onClick={() => onNavigate('login')} className="link-btn">
              Login
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function GoLivePage({ user, onNavigate }) {
  const [formData, setFormData] = useState({
    title: '',
    description: '',
    category: 'other',
  });
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  const copyKey = () => {
    navigator.clipboard.writeText(user.streamKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleGoLive = async (e) => {
    e.preventDefault();
    if (!formData.title) {
      alert('Please enter a stream title');
      return;
    }
    setLoading(true);
    try {
      const { stream } = await api.createStream(formData);
      onNavigate('stream', { streamId: stream._id });
    } catch (err) {
      alert(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="go-live-page">
      <div className="page-header">
        <h1>Go Live</h1>
        <p>Configure your broadcast settings</p>
      </div>

      <div className="setup-grid">
        <div className="setup-card">
          <div className="card-header">
            <h3>Stream Key</h3>
            <span className="card-badge">Private</span>
          </div>
          <div className="stream-key-box">
            <code>{user.streamKey ? `${user.streamKey.substring(0, 20)}...` : 'Loading...'}</code>
            <button className="copy-btn" onClick={copyKey}>
              {copied ? '&#10003; Copied' : '&#128203; Copy'}
            </button>
          </div>
          <p className="help-text">Keep this key secret - it's your broadcast password</p>
        </div>

        <div className="setup-card">
          <div className="card-header">
            <h3>OBS Configuration</h3>
          </div>
          <ol className="setup-steps">
            <li>Open OBS Studio</li>
            <li>Settings &#8594; Stream</li>
            <li>
              Service: <strong>Custom</strong>
            </li>
            <li>
              Server: <code>rtmp://yourdomain.com/live</code>
            </li>
            <li>
              Stream Key: <em>Your key above</em>
            </li>
            <li>Click "Start Streaming"</li>
          </ol>
        </div>
      </div>

      <form onSubmit={handleGoLive} className="stream-form">
        <h3>Stream Details</h3>

        <div className="form-group">
          <label>Title *</label>
          <input
            type="text"
            value={formData.title}
            onChange={(e) => setFormData({ ...formData, title: e.target.value })}
            placeholder="What are you streaming?"
            maxLength={100}
            required
          />
        </div>

        <div className="form-group">
          <label>Description</label>
          <textarea
            value={formData.description}
            onChange={(e) => setFormData({ ...formData, description: e.target.value })}
            placeholder="Tell viewers what to expect..."
            rows="4"
            maxLength={2000}
          />
        </div>

        <div className="form-group">
          <label>Category</label>
          <select
            value={formData.category}
            onChange={(e) => setFormData({ ...formData, category: e.target.value })}
          >
            <option value="gaming">Gaming</option>
            <option value="music">Music</option>
            <option value="talk">Talk Show</option>
            <option value="creative">Creative</option>
            <option value="sports">Sports</option>
            <option value="education">Education</option>
            <option value="tech">Tech</option>
            <option value="irl">IRL</option>
            <option value="other">Other</option>
          </select>
        </div>

        <button type="submit" className="submit-btn" disabled={loading}>
          {loading ? (
            <>
              <span className="spinner"></span> Starting...
            </>
          ) : (
            '&#128640; Start Broadcasting'
          )}
          <div className="btn-glow"></div>
        </button>
      </form>
    </div>
  );
}

function WalletPage({ user }) {
  const [balance, setBalance] = useState(null);
  const [transactions, setTransactions] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    Promise.all([api.getBalance(), api.getTransactions({ limit: 20 })])
      .then(([balanceData, transactionData]) => {
        setBalance(balanceData);
        setTransactions(transactionData.transactions);
      })
      .catch(console.error)
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <LoadingScreen />;

  return (
    <div className="wallet-page">
      <div className="page-header">
        <h1>Wallet</h1>
        <p>Manage your earnings</p>
      </div>

      <div className="wallet-cards">
        <div className="balance-card featured">
          <div className="card-label">Available Balance</div>
          <div className="balance-amount">{balance?.formatted?.balance || '$0.00'}</div>
          <button className="withdraw-btn">
            Withdraw Funds
            <div className="btn-glow"></div>
          </button>
        </div>

        <div className="balance-card">
          <div className="card-label">Total Earned</div>
          <div className="balance-amount secondary">
            {balance?.formatted?.totalEarnings || '$0.00'}
          </div>
        </div>

        <div className="balance-card">
          <div className="card-label">This Month</div>
          <div className="balance-amount secondary">
            {balance?.formatted?.monthlyEarnings || '$0.00'}
          </div>
        </div>
      </div>

      <div className="transactions-section">
        <h3>Recent Transactions</h3>
        {transactions.length === 0 ? (
          <div className="empty-transactions">
            <p>No transactions yet</p>
          </div>
        ) : (
          <div className="transactions-list">
            {transactions.map((tx) => (
              <div key={tx._id} className={`transaction-item ${tx.type}`}>
                <div className="tx-info">
                  <span className="tx-type">{tx.type}</span>
                  <span className="tx-user">
                    {tx.type === 'tip'
                      ? tx.from?._id === user.id
                        ? `To ${tx.to?.username}`
                        : `From ${tx.from?.username}`
                      : tx.type}
                  </span>
                </div>
                <div className="tx-amount">
                  <span className={tx.to?._id === user.id ? 'positive' : 'negative'}>
                    {tx.to?._id === user.id ? '+' : '-'}${(tx.netAmount / 100).toFixed(2)}
                  </span>
                </div>
                <div className="tx-date">
                  {new Date(tx.createdAt).toLocaleDateString()}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function ProfilePage({ user, onNavigate }) {
  const [formData, setFormData] = useState({
    displayName: user.displayName || '',
    bio: user.bio || '',
  });
  const [loading, setLoading] = useState(false);
  const [saved, setSaved] = useState(false);

  const handleSave = async (e) => {
    e.preventDefault();
    setLoading(true);
    try {
      await api.updateProfile(formData);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (error) {
      alert(error.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="profile-page">
      <div className="page-header">
        <h1>Profile Settings</h1>
        <p>Manage your account</p>
      </div>

      <div className="profile-content">
        <div className="profile-avatar-section">
          <div className="large-avatar">
            {user.avatar ? (
              <img src={user.avatar} alt={user.username} />
            ) : (
              <span>{user.username[0].toUpperCase()}</span>
            )}
          </div>
          <button className="change-avatar-btn">Change Avatar</button>
        </div>

        <form onSubmit={handleSave} className="profile-form">
          <div className="form-group">
            <label>Username</label>
            <input type="text" value={user.username} disabled />
            <span className="help-text">Username cannot be changed</span>
          </div>

          <div className="form-group">
            <label>Display Name</label>
            <input
              type="text"
              value={formData.displayName}
              onChange={(e) => setFormData({ ...formData, displayName: e.target.value })}
              placeholder="How others see you"
              maxLength={50}
            />
          </div>

          <div className="form-group">
            <label>Bio</label>
            <textarea
              value={formData.bio}
              onChange={(e) => setFormData({ ...formData, bio: e.target.value })}
              placeholder="Tell others about yourself..."
              rows={4}
              maxLength={500}
            />
          </div>

          <button type="submit" className="submit-btn" disabled={loading}>
            {loading ? 'Saving...' : saved ? '&#10003; Saved!' : 'Save Changes'}
          </button>
        </form>
      </div>
    </div>
  );
}

function UserProfilePage({ username, currentUser, onNavigate }) {
  const [user, setUser] = useState(null);
  const [streams, setStreams] = useState([]);
  const [isFollowing, setIsFollowing] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    Promise.all([api.getUser(username)])
      .then(([{ user }]) => {
        setUser(user);
        setIsFollowing(
          currentUser?.following?.includes(user._id) || false
        );
      })
      .catch(console.error)
      .finally(() => setLoading(false));
  }, [username, currentUser]);

  const handleFollow = async () => {
    if (!currentUser || !user) return;
    try {
      const { following } = await api.followUser(user.id);
      setIsFollowing(following);
    } catch (error) {
      console.error('Follow error:', error);
    }
  };

  if (loading) return <LoadingScreen />;
  if (!user) return <div className="error-page">User not found</div>;

  return (
    <div className="user-profile-page">
      <div className="profile-header">
        <div className="profile-cover"></div>
        <div className="profile-info">
          <div className="profile-avatar large">
            {user.avatar ? (
              <img src={user.avatar} alt={user.username} />
            ) : (
              <span>{user.username[0].toUpperCase()}</span>
            )}
          </div>
          <div className="profile-details">
            <h1>
              {user.displayName || user.username}
              {user.verified && <span className="verified-badge large">&#10003;</span>}
            </h1>
            <p className="username">@{user.username}</p>
            {user.bio && <p className="bio">{user.bio}</p>}
            <div className="profile-stats">
              <div className="stat">
                <span className="stat-value">{user.followerCount || 0}</span>
                <span className="stat-label">Followers</span>
              </div>
              <div className="stat">
                <span className="stat-value">{user.followingCount || 0}</span>
                <span className="stat-label">Following</span>
              </div>
            </div>
          </div>
          {currentUser && currentUser.id !== user.id && (
            <button
              className={`follow-btn large ${isFollowing ? 'following' : ''}`}
              onClick={handleFollow}
            >
              {isFollowing ? 'Following' : 'Follow'}
            </button>
          )}
        </div>
      </div>

      <div className="profile-streams">
        <h2>Past Streams</h2>
        {streams.length === 0 ? (
          <div className="empty-state small">
            <p>No streams yet</p>
          </div>
        ) : (
          <div className="stream-grid">
            {streams.map((stream, idx) => (
              <StreamCard key={stream._id} stream={stream} index={idx} onNavigate={onNavigate} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function NotificationsPage({ notifications, setNotifications, setUnreadCount }) {
  const handleMarkAllRead = async () => {
    try {
      await api.markAllNotificationsRead();
      setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
      setUnreadCount(0);
    } catch (error) {
      console.error('Mark all read error:', error);
    }
  };

  return (
    <div className="notifications-page">
      <div className="page-header">
        <h1>Notifications</h1>
        <button className="mark-read-btn" onClick={handleMarkAllRead}>
          Mark all as read
        </button>
      </div>

      <div className="notifications-list">
        {notifications.length === 0 ? (
          <div className="empty-state">
            <p>No notifications yet</p>
          </div>
        ) : (
          notifications.map((notification) => (
            <div
              key={notification._id || notification.id}
              className={`notification-item ${notification.read ? 'read' : 'unread'}`}
            >
              <div className="notification-icon">
                {notification.type === 'follow' && '&#128101;'}
                {notification.type === 'tip' && '&#128176;'}
                {notification.type === 'stream_start' && '&#128225;'}
                {notification.type === 'system' && '&#128276;'}
              </div>
              <div className="notification-content">
                <h4>{notification.title}</h4>
                <p>{notification.message}</p>
                <span className="notification-time">
                  {new Date(notification.createdAt).toLocaleDateString()}
                </span>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
