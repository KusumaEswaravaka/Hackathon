require('dotenv').config();

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const sqlite3 = require('sqlite3').verbose();
const axios = require('axios');
const OpenAI = require('openai');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// Debug: Check if environment variables are loaded
console.log('Environment check:');
console.log('PORT:', PORT);
console.log('OPENAI_API_KEY loaded:', process.env.OPENAI_API_KEY ? 'Yes' : 'No');
if (process.env.OPENAI_API_KEY) {
  console.log('API Key starts with:', process.env.OPENAI_API_KEY.substring(0, 10) + '...');
}

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Configure multer for file uploads
const upload = multer({ dest: 'uploads/' });

// Initialize OpenAI - with better error handling
let openai;
try {
  if (!process.env.OPENAI_API_KEY) {
    console.error('ERROR: OPENAI_API_KEY is not set in environment variables');
    console.log('Please check your .env file contains: OPENAI_API_KEY=your-api-key-here');
    process.exit(1);
  }
  
  openai = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY
  });
  
  console.log('OpenAI client initialized successfully');
} catch (error) {
  console.error('Failed to initialize OpenAI client:', error.message);
  process.exit(1);
}

// Initialize SQLite database
const db = new sqlite3.Database('job_portal.db');

// Create tables
db.serialize(() => {
  // Jobs table
  db.run(`CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    company TEXT NOT NULL,
    location TEXT NOT NULL,
    description TEXT NOT NULL,
    skills TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Candidates table
  db.run(`CREATE TABLE IF NOT EXISTS candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    resume_text TEXT NOT NULL,
    extracted_skills TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Matches table
  db.run(`CREATE TABLE IF NOT EXISTS matches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    candidate_id INTEGER,
    job_id INTEGER,
    match_score REAL,
    matching_skills TEXT,
    missing_skills TEXT,
    explanation TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (candidate_id) REFERENCES candidates (id),
    FOREIGN KEY (job_id) REFERENCES jobs (id)
  )`);
});

// Fetch and store jobs from API
async function fetchAndStoreJobs() {
  try {
    const response = await axios.get('https://jsonplaceholder.typicode.com/posts');
    const jobs = response.data.slice(0, 20).map((post, index) => ({
      title: post.title,
      company: Company ${index + 1},
      location: ['New York', 'San Francisco', 'London', 'Berlin', 'Tokyo'][index % 5],
      description: post.body,
      skills: null
    }));

    // Clear existing jobs
    db.run('DELETE FROM jobs');

    // Insert new jobs
    const stmt = db.prepare('INSERT INTO jobs (title, company, location, description) VALUES (?, ?, ?, ?)');
    jobs.forEach(job => {
      stmt.run(job.title, job.company, job.location, job.description);
    });
    stmt.finalize();

    console.log('Jobs fetched and stored successfully');
  } catch (error) {
    console.error('Error fetching jobs:', error);
  }
}

// Initialize jobs on startup
fetchAndStoreJobs();

// API Routes

// Get all jobs with search and filters
app.get('/api/jobs', (req, res) => {
  const { search, location, company } = req.query;
  let query = 'SELECT * FROM jobs WHERE 1=1';
  const params = [];

  if (search) {
    query += ' AND (title LIKE ? OR description LIKE ?)';
    params.push(%${search}%, %${search}%);
  }
  if (location) {
    query += ' AND location LIKE ?';
    params.push(%${location}%);
  }
  if (company) {
    query += ' AND company LIKE ?';
    params.push(%${company}%);
  }

  query += ' ORDER BY created_at DESC';

  db.all(query, params, (err, rows) => {
    if (err) {
      res.status(500).json({ error: err.message });
      return;
    }
    res.json(rows);
  });
});

// Upload resume and extract text
app.post('/api/upload-resume', upload.single('resume'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const pdfBuffer = fs.readFileSync(req.file.path);
    const pdfData = await pdfParse(pdfBuffer);
    
    // Clean up uploaded file
    fs.unlinkSync(req.file.path);

    const { name, email } = req.body;

    // Store candidate data
    db.run(
      'INSERT INTO candidates (name, email, resume_text) VALUES (?, ?, ?)',
      [name, email, pdfData.text],
      function(err) {
        if (err) {
          res.status(500).json({ error: err.message });
          return;
        }

        res.json({
          message: 'Resume uploaded successfully',
          candidateId: this.lastID,
          extractedText: pdfData.text
        });
      }
    );
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Extract skills using LLM
app.post('/api/extract-skills', async (req, res) => {
  try {
    const { text, type } = req.body; // type: 'resume' or 'job'

    const prompt = type === 'resume' 
      ? Extract technical skills, programming languages, frameworks, tools, and soft skills from this resume text. Return only a comma-separated list of skills: ${text}
      : Extract required skills, technologies, and qualifications from this job description. Return only a comma-separated list of skills: ${text};

    const completion = await openai.chat.completions.create({
      model: process.env.OPENAI_MODEL || "gpt-3.5-turbo",
      messages: [{ role: "user", content: prompt }],
      max_tokens: 200
    });

    const skills = completion.choices[0].message.content.trim();
    
    res.json({ skills });
  } catch (error) {
    console.error('Error extracting skills:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get job recommendations for a candidate
app.get('/api/recommendations/:candidateId', async (req, res) => {
  try {
    const candidateId = req.params.candidateId;

    // Get candidate data
    db.get('SELECT * FROM candidates WHERE id = ?', [candidateId], async (err, candidate) => {
      if (err) {
        res.status(500).json({ error: err.message });
        return;
      }

      if (!candidate) {
        res.status(404).json({ error: 'Candidate not found' });
        return;
      }

      // Get all jobs
      db.all('SELECT * FROM jobs', async (err, jobs) => {
        if (err) {
          res.status(500).json({ error: err.message });
          return;
        }

        const recommendations = [];

        for (const job of jobs) {
          try {
            // Extract skills for both resume and job
            const [resumeSkills, jobSkills] = await Promise.all([
              extractSkills(candidate.resume_text, 'resume'),
              extractSkills(job.description, 'job')
            ]);

            // Calculate match score
            const matchResult = calculateMatch(resumeSkills, jobSkills);
            
            // Store match in database
            db.run(
              'INSERT INTO matches (candidate_id, job_id, match_score, matching_skills, missing_skills, explanation) VALUES (?, ?, ?, ?, ?, ?)',
              [candidateId, job.id, matchResult.score, matchResult.matching.join(', '), matchResult.missing.join(', '), matchResult.explanation]
            );

            recommendations.push({
              job,
              matchScore: matchResult.score,
              matchingSkills: matchResult.matching,
              missingSkills: matchResult.missing,
              explanation: matchResult.explanation
            });
          } catch (error) {
            console.error('Error processing job:', error);
          }
        }

        // Sort by match score
        recommendations.sort((a, b) => b.matchScore - a.matchScore);

        res.json(recommendations);
      });
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Helper function to extract skills using LLM
async function extractSkills(text, type) {
  try {
    const prompt = type === 'resume' 
      ? Extract technical skills, programming languages, frameworks, tools, and soft skills from this resume text. Return only a comma-separated list of skills: ${text}
      : Extract required skills, technologies, and qualifications from this job description. Return only a comma-separated list of skills: ${text};

    const completion = await openai.chat.completions.create({
      model: process.env.OPENAI_MODEL || "gpt-3.5-turbo",
      messages: [{ role: "user", content: prompt }],
      max_tokens: 200
    });

    return completion.choices[0].message.content.trim().split(',').map(s => s.trim()).filter(s => s.length > 0);
  } catch (error) {
    console.error('Error in extractSkills:', error);
    // Return empty array if API call fails
    return [];
  }
}

// Helper function to calculate match score
function calculateMatch(resumeSkills, jobSkills) {
  const resumeSet = new Set(resumeSkills.map(s => s.toLowerCase()));
  const jobSet = new Set(jobSkills.map(s => s.toLowerCase()));
  
  const matching = [...resumeSet].filter(skill => jobSet.has(skill));
  const missing = [...jobSet].filter(skill => !resumeSet.has(skill));
  
  const score = jobSkills.length > 0 ? (matching.length / jobSkills.length) * 100 : 0;
  
  const explanation = `You have ${matching.length} out of ${jobSkills.length} required skills. ` +
    `Matching: ${matching.join(', ') || 'None'}. ` +
    Missing: ${missing.join(', ') || 'None'}.;

  return { score: Math.round(score), matching, missing, explanation };
}

// Serve the main page
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Error handling middleware
app.use((error, req, res, next) => {
  console.error('Unhandled error:', error);
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, () => {
  console.log(Server running on http://localhost:${PORT});
  console.log('Environment variables loaded successfully');
});