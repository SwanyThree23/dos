// SeeWhy LIVE - MongoDB Initialization Script
// Creates database, collections, indexes, and initial admin user

// Switch to seewhy database
db = db.getSiblingDB('seewhy');

// Create collections with validation
db.createCollection('users', {
  validator: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['username', 'email', 'password'],
      properties: {
        username: {
          bsonType: 'string',
          minLength: 3,
          maxLength: 30,
          description: 'Username must be between 3-30 characters'
        },
        email: {
          bsonType: 'string',
          pattern: '^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$',
          description: 'Must be a valid email address'
        },
        password: {
          bsonType: 'string',
          minLength: 60,
          description: 'Password hash'
        }
      }
    }
  }
});

db.createCollection('streams');
db.createCollection('transactions');
db.createCollection('notifications');
db.createCollection('chatmessages');

// Create indexes for users collection
db.users.createIndex({ username: 1 }, { unique: true });
db.users.createIndex({ email: 1 }, { unique: true });
db.users.createIndex({ streamKey: 1 }, { unique: true, sparse: true });
db.users.createIndex({ 'stats.totalViewers': -1 });
db.users.createIndex({ createdAt: -1 });
db.users.createIndex(
  { username: 'text', displayName: 'text' },
  { weights: { username: 10, displayName: 5 } }
);

// Create indexes for streams collection
db.streams.createIndex({ live: 1, viewers: -1 });
db.streams.createIndex({ host: 1, createdAt: -1 });
db.streams.createIndex({ category: 1, live: 1 });
db.streams.createIndex({ tags: 1 });
db.streams.createIndex({ featured: 1, live: 1 });
db.streams.createIndex({ scheduledFor: 1 });
db.streams.createIndex({ createdAt: -1 });
db.streams.createIndex(
  { title: 'text', description: 'text', tags: 'text' },
  { weights: { title: 10, tags: 5, description: 1 } }
);

// Create indexes for transactions collection
db.transactions.createIndex({ from: 1, createdAt: -1 });
db.transactions.createIndex({ to: 1, createdAt: -1 });
db.transactions.createIndex({ status: 1 });
db.transactions.createIndex({ stripePaymentIntentId: 1 });
db.transactions.createIndex({ type: 1, createdAt: -1 });

// Create indexes for notifications collection
db.notifications.createIndex({ user: 1, read: 1, createdAt: -1 });
db.notifications.createIndex(
  { createdAt: 1 },
  { expireAfterSeconds: 2592000 } // TTL: 30 days
);

// Create indexes for chat messages collection
db.chatmessages.createIndex({ stream: 1, createdAt: -1 });
db.chatmessages.createIndex({ user: 1 });
db.chatmessages.createIndex(
  { createdAt: 1 },
  { expireAfterSeconds: 604800 } // TTL: 7 days
);

// Create application user with limited permissions
db.createUser({
  user: 'seewhy_app',
  pwd: 'seewhy_app_password', // Change in production
  roles: [
    {
      role: 'readWrite',
      db: 'seewhy'
    }
  ]
});

print('MongoDB initialization completed successfully');
print('Collections created: users, streams, transactions, notifications, chatmessages');
print('Indexes created for optimal query performance');
