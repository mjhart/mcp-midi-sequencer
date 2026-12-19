document.addEventListener('DOMContentLoaded', () => {
    const arrangementSelect = document.getElementById('arrangement-select');
    const arrangementDetails = document.getElementById('arrangement-details');

    let fullState = null;

    fetch('/api/state')
        .then(response => response.json())
        .then(state => {
            fullState = state;
            populateArrangementSelector(state.arrangements);
        })
        .catch(error => {
            console.error('Error fetching state:', error);
            arrangementDetails.innerHTML = '<p>Error loading data from server.</p>';
        });

    function populateArrangementSelector(arrangements) {
        if (arrangements.length === 0) {
            arrangementSelect.innerHTML = '<option>No arrangements found</option>';
            return;
        }

        arrangements.forEach(arrangement => {
            const option = document.createElement('option');
            option.value = arrangement.arrangementId;
            option.textContent = arrangement.name;
            arrangementSelect.appendChild(option);
        });
    }

    arrangementSelect.addEventListener('change', (event) => {
        const selectedArrangementId = event.target.value;
        if (!selectedArrangementId) {
            arrangementDetails.innerHTML = '<p>Select an arrangement to see its details here.</p>';
            return;
        }

        const selectedArrangement = fullState.arrangements.find(a => a.arrangementId === selectedArrangementId);
        displayArrangementDetails(selectedArrangement);
    });

    function displayArrangementDetails(arrangement) {
        if (!arrangement) {
            arrangementDetails.innerHTML = '<p>Arrangement not found.</p>';
            return;
        }

        let html = `<h3>${arrangement.name}</h3>`;
        html += '<ul>';
        arrangement.steps.forEach(step => {
            html += `<li>Repetitions: ${step.repetitions}</li>`;
        });
        html += '</ul>';

        arrangementDetails.innerHTML = html;
    }
}); 